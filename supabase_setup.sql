-- ============================================================================
-- LaLiga Fantasy — Base de datos y motor antitrampas para "La Casa de Apuestas"
-- ============================================================================
-- INSTRUCCIONES:
-- 1. Entra en tu proyecto de Supabase -> menú izquierdo "SQL Editor".
-- 2. Pulsa "New query", pega TODO este archivo y pulsa "Run" (Ctrl + Enter).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Carteras de monedas virtuales de cada mánager (lectura pública, escritura bloqueada)
CREATE TABLE IF NOT EXISTS public.betting_wallets (
  equipo_id TEXT PRIMARY KEY,
  manager_name TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 1000,
  total_wagered INTEGER NOT NULL DEFAULT 0,
  total_won INTEGER NOT NULL DEFAULT 0,
  bets_won INTEGER NOT NULL DEFAULT 0,
  bets_lost INTEGER NOT NULL DEFAULT 0,
  last_stipend_week INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. PINs cifrados (SHA-256) — 100% PRIVADO, nadie desde el navegador puede leer esta tabla
CREATE TABLE IF NOT EXISTS public.manager_pins (
  equipo_id TEXT PRIMARY KEY REFERENCES public.betting_wallets(equipo_id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Mercados y cuotas oficiales de cada jornada (generados por fetch_league.py)
CREATE TABLE IF NOT EXISTS public.betting_markets (
  id TEXT PRIMARY KEY,
  jornada INTEGER NOT NULL,
  market_type TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT DEFAULT '',
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  closes_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  winning_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Apuestas registradas
CREATE TABLE IF NOT EXISTS public.bets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jornada INTEGER NOT NULL,
  market_id TEXT NOT NULL REFERENCES public.betting_markets(id) ON DELETE CASCADE,
  equipo_id TEXT NOT NULL REFERENCES public.betting_wallets(equipo_id) ON DELETE CASCADE,
  manager_name TEXT NOT NULL,
  selection_key TEXT NOT NULL,
  selection_label TEXT NOT NULL,
  odds NUMERIC(6, 2) NOT NULL,
  stake INTEGER NOT NULL CHECK (stake > 0),
  potential_payout INTEGER NOT NULL,
  payout INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bets_jornada ON public.bets (jornada DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bets_market_equipo ON public.bets (market_id, equipo_id);
CREATE INDEX IF NOT EXISTS idx_markets_jornada ON public.betting_markets (jornada DESC);

-- ============================================================================
-- Seguridad Row Level Security (RLS)
-- ============================================================================
ALTER TABLE public.betting_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.manager_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.betting_markets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bets ENABLE ROW LEVEL SECURITY;

-- Limpiar políticas previas si se vuelve a ejecutar este script
DROP POLICY IF EXISTS "public_read_wallets" ON public.betting_wallets;
DROP POLICY IF EXISTS "public_read_markets" ON public.betting_markets;
DROP POLICY IF EXISTS "public_read_bets" ON public.bets;

-- Lectura pública solo para tablas visibles (NUNCA para manager_pins)
CREATE POLICY "public_read_wallets"
  ON public.betting_wallets FOR SELECT
  TO anon, authenticated
  USING (true);

CREATE POLICY "public_read_markets"
  ON public.betting_markets FOR SELECT
  TO anon, authenticated
  USING (true);

CREATE POLICY "public_read_bets"
  ON public.bets FOR SELECT
  TO anon, authenticated
  USING (true);

-- Nota: No existen políticas INSERT/UPDATE/DELETE para anon.
-- Toda escritura desde la web pasa obligatoriamente por las funciones seguras de abajo.

-- ============================================================================
-- Funciones seguras en servidor (antitrampas: PIN + hora oficial + saldo real)
-- ============================================================================

CREATE OR REPLACE FUNCTION public._check_pin(p_equipo_id TEXT, p_pin TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_stored TEXT;
  v_calc TEXT;
BEGIN
  SELECT pin_hash INTO v_stored
  FROM public.manager_pins
  WHERE equipo_id = p_equipo_id;

  IF v_stored IS NULL THEN
    RETURN FALSE;
  END IF;

  v_calc := encode(digest(p_equipo_id || ':' || trim(coalesce(p_pin, '')), 'sha256'), 'hex');
  RETURN v_stored = v_calc;
END;
$$;

-- 1) Verificar PIN para iniciar sesión en la sección de apuestas
CREATE OR REPLACE FUNCTION public.verify_manager_pin(p_equipo_id TEXT, p_pin TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_wallet RECORD;
BEGIN
  IF NOT public._check_pin(p_equipo_id, p_pin) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN incorrecto. Comprueba tus 4 dígitos.');
  END IF;

  SELECT equipo_id, manager_name, balance
  INTO v_wallet
  FROM public.betting_wallets
  WHERE equipo_id = p_equipo_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Mánager no encontrado.');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'equipo_id', v_wallet.equipo_id,
    'manager_name', v_wallet.manager_name,
    'balance', v_wallet.balance
  );
END;
$$;

-- 2) Registrar una apuesta con validación estricta en servidor
CREATE OR REPLACE FUNCTION public.place_bet(
  p_equipo_id TEXT,
  p_pin TEXT,
  p_market_id TEXT,
  p_selection_key TEXT,
  p_stake INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_wallet RECORD;
  v_market RECORD;
  v_option JSONB;
  v_label TEXT;
  v_odds NUMERIC(6, 2);
  v_payout INTEGER;
  v_existing UUID;
  v_bet_id UUID;
BEGIN
  -- 1. Validar PIN
  IF NOT public._check_pin(p_equipo_id, p_pin) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN incorrecto.');
  END IF;

  -- 2. Validar importe
  IF p_stake IS NULL OR p_stake < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'La apuesta mínima es de 10 monedas.');
  END IF;

  -- 3. Validar mercado y hora oficial del servidor
  SELECT * INTO v_market
  FROM public.betting_markets
  WHERE id = p_market_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Mercado no encontrado.');
  END IF;

  IF v_market.status <> 'open' OR NOW() >= v_market.closes_at THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Este mercado ya está cerrado (la jornada ha comenzado).');
  END IF;

  -- 4. Buscar la cuota oficial dentro del mercado (nunca se fía del cliente)
  SELECT elem INTO v_option
  FROM jsonb_array_elements(v_market.options) AS elem
  WHERE elem->>'key' = p_selection_key
  LIMIT 1;

  IF v_option IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Opción de apuesta no válida.');
  END IF;

  v_label := v_option->>'label';
  v_odds := (v_option->>'odds')::NUMERIC(6, 2);
  v_payout := ROUND(p_stake * v_odds)::INTEGER;

  -- 5. Bloquear cartera para evitar dobles clics simultáneos
  SELECT * INTO v_wallet
  FROM public.betting_wallets
  WHERE equipo_id = p_equipo_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Cartera no encontrada.');
  END IF;

  -- 6. Evitar duplicar apuesta en el mismo mercado (debe cancelar la anterior primero)
  SELECT id INTO v_existing
  FROM public.bets
  WHERE market_id = p_market_id
    AND equipo_id = p_equipo_id
    AND status = 'pending'
  LIMIT 1;

  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'Ya tienes una apuesta activa en este mercado. Cancélala antes si quieres cambiarla.'
    );
  END IF;

  -- 7. Comprobar saldo real
  IF v_wallet.balance < p_stake THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', format('Saldo insuficiente: tienes %s monedas.', v_wallet.balance)
    );
  END IF;

  -- 8. Descontar monedas y guardar apuesta
  UPDATE public.betting_wallets
  SET balance = balance - p_stake,
      total_wagered = total_wagered + p_stake,
      updated_at = NOW()
  WHERE equipo_id = p_equipo_id;

  INSERT INTO public.bets (
    jornada, market_id, equipo_id, manager_name,
    selection_key, selection_label, odds, stake, potential_payout, status
  ) VALUES (
    v_market.jornada, p_market_id, p_equipo_id, v_wallet.manager_name,
    p_selection_key, v_label, v_odds, p_stake, v_payout, 'pending'
  )
  RETURNING id INTO v_bet_id;

  RETURN jsonb_build_object(
    'ok', true,
    'bet_id', v_bet_id,
    'new_balance', v_wallet.balance - p_stake,
    'potential_payout', v_payout
  );
END;
$$;

-- 3) Cancelar una apuesta propia antes del inicio de la jornada (devuelve el 100%)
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
  v_new_balance INTEGER;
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

-- Permisos explícitos de tabla y esquema (funciona con cualquier configuración de Data API)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON public.betting_wallets, public.betting_markets, public.bets TO anon, authenticated;
REVOKE ALL ON public.manager_pins FROM anon, authenticated;
GRANT ALL ON public.betting_wallets, public.manager_pins, public.betting_markets, public.bets TO service_role;

-- Permisos de ejecución para la web pública (anon)
REVOKE ALL ON FUNCTION public._check_pin(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_manager_pin(TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_bet(TEXT, TEXT, TEXT, TEXT, INTEGER) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_bet(TEXT, TEXT, UUID) TO anon, authenticated;
