-- ============================================================================
-- LaLiga Fantasy — Extensión de Apuestas Combinadas (Parlays) para Supabase
-- ============================================================================
-- INSTRUCCIONES:
-- 1. En Supabase -> SQL Editor -> + New query.
-- 2. Pega este script y pulsa "Run".
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.combo_bets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jornada INTEGER NOT NULL,
  equipo_id TEXT NOT NULL REFERENCES public.betting_wallets(equipo_id) ON DELETE CASCADE,
  manager_name TEXT NOT NULL,
  legs JSONB NOT NULL,
  combined_odds NUMERIC NOT NULL,
  stake INTEGER NOT NULL CHECK (stake >= 10),
  potential_payout BIGINT NOT NULL,
  payout BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ampliar precisión en tablas existentes para soportar combinadas sin tope de cuota ni de selecciones
ALTER TABLE public.combo_bets ALTER COLUMN combined_odds TYPE NUMERIC;
ALTER TABLE public.combo_bets ALTER COLUMN potential_payout TYPE BIGINT;
ALTER TABLE public.combo_bets ALTER COLUMN payout TYPE BIGINT;
ALTER TABLE public.betting_wallets ALTER COLUMN balance TYPE BIGINT;
ALTER TABLE public.betting_wallets ALTER COLUMN total_wagered TYPE BIGINT;
ALTER TABLE public.betting_wallets ALTER COLUMN total_won TYPE BIGINT;

CREATE INDEX IF NOT EXISTS idx_combo_bets_jornada ON public.combo_bets (jornada DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_combo_bets_equipo ON public.combo_bets (equipo_id, status);

ALTER TABLE public.combo_bets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "public_read_combo_bets" ON public.combo_bets;
CREATE POLICY "public_read_combo_bets"
  ON public.combo_bets FOR SELECT
  TO anon, authenticated
  USING (true);

GRANT SELECT ON public.combo_bets TO anon, authenticated;
GRANT ALL ON public.combo_bets TO service_role;

-- 1) Registrar una apuesta combinada (2 o más mercados distintos, todo validado en servidor)
CREATE OR REPLACE FUNCTION public.place_combo_bet(
  p_equipo_id TEXT,
  p_pin TEXT,
  p_legs JSONB,
  p_stake INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_wallet RECORD;
  v_leg JSONB;
  v_market RECORD;
  v_option JSONB;
  v_market_id TEXT;
  v_sel_key TEXT;
  v_seen_markets TEXT[] := ARRAY[]::TEXT[];
  v_built_legs JSONB := '[]'::jsonb;
  v_jornada INTEGER := NULL;
  v_combined_odds NUMERIC := 1.0;
  v_final_odds NUMERIC;
  v_payout BIGINT;
  v_combo_id UUID;
BEGIN
  -- 1. Validar PIN
  IF NOT public._check_pin(p_equipo_id, p_pin) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN incorrecto.');
  END IF;

  -- 2. Validar importe y número mínimo de selecciones (sin límite máximo de selecciones ni de cuota)
  IF p_stake IS NULL OR p_stake < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'La apuesta mínima en combinada es de 10 monedas.');
  END IF;

  IF p_legs IS NULL OR jsonb_typeof(p_legs) <> 'array' OR jsonb_array_length(p_legs) < 2 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Una combinada necesita al menos 2 selecciones de mercados distintos.');
  END IF;

  -- 3. Validar cada selección contra los mercados y cuotas oficiales del servidor
  FOR v_leg IN SELECT * FROM jsonb_array_elements(p_legs)
  LOOP
    v_market_id := v_leg->>'market_id';
    v_sel_key := v_leg->>'selection_key';

    IF v_market_id IS NULL OR v_sel_key IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Selección incompleta en la combinada.');
    END IF;

    IF v_market_id = ANY(v_seen_markets) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'No puedes combinar dos opciones del mismo mercado.');
    END IF;
    v_seen_markets := array_append(v_seen_markets, v_market_id);

    SELECT * INTO v_market
    FROM public.betting_markets
    WHERE id = v_market_id;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Uno de los mercados seleccionados no existe.');
    END IF;

    IF v_market.status <> 'open' OR NOW() >= v_market.closes_at THEN
      RETURN jsonb_build_object('ok', false, 'error', format('El mercado "%s" ya está cerrado.', v_market.title));
    END IF;

    IF v_jornada IS NULL THEN
      v_jornada := v_market.jornada;
    ELSIF v_jornada <> v_market.jornada THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Todas las selecciones de la combinada deben ser de la misma jornada.');
    END IF;

    SELECT elem INTO v_option
    FROM jsonb_array_elements(v_market.options) AS elem
    WHERE elem->>'key' = v_sel_key
    LIMIT 1;

    IF v_option IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Una de las opciones seleccionadas no es válida.');
    END IF;

    v_combined_odds := v_combined_odds * (v_option->>'odds')::NUMERIC;
    v_built_legs := v_built_legs || jsonb_build_array(
      jsonb_build_object(
        'market_id', v_market.id,
        'market_title', v_market.title,
        'selection_key', v_sel_key,
        'selection_label', v_option->>'label',
        'odds', (v_option->>'odds')::NUMERIC(6, 2),
        'status', 'pending'
      )
    );
  END LOOP;

  v_final_odds := ROUND(v_combined_odds, 2);
  v_payout := ROUND(p_stake * v_final_odds)::BIGINT;

  -- 4. Bloquear cartera y comprobar saldo real
  SELECT * INTO v_wallet
  FROM public.betting_wallets
  WHERE equipo_id = p_equipo_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Cartera no encontrada.');
  END IF;

  IF v_wallet.balance < p_stake THEN
    RETURN jsonb_build_object('ok', false, 'error', format('Saldo insuficiente: tienes %s monedas.', v_wallet.balance));
  END IF;

  -- 5. Descontar saldo y guardar combinada
  UPDATE public.betting_wallets
  SET balance = balance - p_stake,
      total_wagered = total_wagered + p_stake,
      updated_at = NOW()
  WHERE equipo_id = p_equipo_id;

  INSERT INTO public.combo_bets (
    jornada, equipo_id, manager_name, legs, combined_odds, stake, potential_payout, status
  ) VALUES (
    v_jornada, p_equipo_id, v_wallet.manager_name, v_built_legs, v_final_odds, p_stake, v_payout, 'pending'
  )
  RETURNING id INTO v_combo_id;

  RETURN jsonb_build_object(
    'ok', true,
    'combo_id', v_combo_id,
    'combined_odds', v_final_odds,
    'potential_payout', v_payout,
    'new_balance', v_wallet.balance - p_stake
  );
END;
$$;

-- 2) Cancelar una combinada propia antes del inicio de la jornada (devuelve el 100%)
CREATE OR REPLACE FUNCTION public.cancel_combo_bet(
  p_equipo_id TEXT,
  p_pin TEXT,
  p_combo_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_combo RECORD;
  v_leg JSONB;
  v_market RECORD;
  v_new_balance BIGINT;
BEGIN
  IF NOT public._check_pin(p_equipo_id, p_pin) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN incorrecto.');
  END IF;

  SELECT * INTO v_combo
  FROM public.combo_bets
  WHERE id = p_combo_id AND equipo_id = p_equipo_id
  FOR UPDATE;

  IF NOT FOUND OR v_combo.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Combinada no encontrada o ya liquidada.');
  END IF;

  FOR v_leg IN SELECT * FROM jsonb_array_elements(v_combo.legs)
  LOOP
    SELECT * INTO v_market
    FROM public.betting_markets
    WHERE id = v_leg->>'market_id';

    IF NOT FOUND OR v_market.status <> 'open' OR NOW() >= v_market.closes_at THEN
      RETURN jsonb_build_object('ok', false, 'error', 'No se puede cancelar: la jornada ya comenzó.');
    END IF;
  END LOOP;

  DELETE FROM public.combo_bets WHERE id = p_combo_id;

  UPDATE public.betting_wallets
  SET balance = balance + v_combo.stake,
      total_wagered = GREATEST(0, total_wagered - v_combo.stake),
      updated_at = NOW()
  WHERE equipo_id = p_equipo_id
  RETURNING balance INTO v_new_balance;

  RETURN jsonb_build_object(
    'ok', true,
    'new_balance', v_new_balance
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.place_combo_bet(TEXT, TEXT, JSONB, INTEGER) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_combo_bet(TEXT, TEXT, UUID) TO anon, authenticated;

-- Asegurar compatibilidad BIGINT al cancelar apuestas individuales con saldos altos
CREATE OR REPLACE FUNCTION public.cancel_bet(
  p_equipo_id TEXT,
  p_pin TEXT,
  p_bet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_bet RECORD;
  v_market RECORD;
  v_new_balance BIGINT;
BEGIN
  IF NOT public._check_pin(p_equipo_id, p_pin) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN incorrecto.');
  END IF;

  SELECT * INTO v_bet
  FROM public.bets
  WHERE id = p_bet_id AND equipo_id = p_equipo_id
  FOR UPDATE;

  IF NOT FOUND OR v_bet.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Apuesta no encontrada o ya liquidada.');
  END IF;

  SELECT * INTO v_market
  FROM public.betting_markets
  WHERE id = v_bet.market_id;

  IF v_market.status <> 'open' OR NOW() >= v_market.closes_at THEN
    RETURN jsonb_build_object('ok', false, 'error', 'No se puede cancelar: la jornada ya comenzó.');
  END IF;

  DELETE FROM public.bets WHERE id = p_bet_id;

  UPDATE public.betting_wallets
  SET balance = balance + v_bet.stake,
      total_wagered = GREATEST(0, total_wagered - v_bet.stake),
      updated_at = NOW()
  WHERE equipo_id = p_equipo_id
  RETURNING balance INTO v_new_balance;

  RETURN jsonb_build_object(
    'ok', true,
    'new_balance', v_new_balance
  );
END;
$$;
GRANT EXECUTE ON FUNCTION public.cancel_bet(TEXT, TEXT, UUID) TO anon, authenticated;
