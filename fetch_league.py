#!/usr/bin/env python3
"""
Extractor de datos de LaLiga Fantasy -> datos.json

No necesita instalar librerías externas (usa solo la librería estándar de Python).
Incluye inicio de sesión oficial desde el PC (OAuth2 + PKCE de LaLiga) para que
funcione aunque la app de LaLiga Fantasy sea solo de móvil (Android/iOS).

Uso:
  python fetch_league.py --login         -> Inicia sesión en el navegador del PC y guarda .env
  python fetch_league.py --listar-ligas  -> Muestra tus ligas y su LEAGUE_ID
  python fetch_league.py                 -> Descarga tu liga y genera datos.json
  python fetch_league.py --debug         -> Guarda respuestas crudas en debug_api.json
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Asegurar salida UTF-8 en consolas Windows
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

BASE_DIR = Path(__file__).resolve().parent
ENV_PATH = BASE_DIR / ".env"
PKCE_PATH = BASE_DIR / ".pkce.json"
OUTPUT_PATH = BASE_DIR / "datos.json"
DEBUG_PATH = BASE_DIR / "debug_api.json"

# Configuración pública del inicio de sesión oficial de LaLiga (Azure AD B2C)
OAUTH_BASE = "https://login.laliga.es/laligadspprob2c.onmicrosoft.com/oauth2/v2.0"
AUTHORIZE_ENDPOINT = f"{OAUTH_BASE}/authorize"
TOKEN_ENDPOINT = f"{OAUTH_BASE}/token"
SIGNIN_POLICY = "B2C_1A_5ULAIP_PARAMETRIZED_SIGNIN"
OAUTH_CLIENT_ID = "af88bcff-1157-40a0-b579-030728aacf0b"
OAUTH_REDIRECT_URI = "authredirect://com.lfp.laligafantasy"
OAUTH_SCOPE = "openid offline_access"

COMPETITION_ID = "1"  # LaLiga

DEFAULT_HOSTS = [
    "https://fantasy-api.llt-services.com",
    "https://api-fantasy.llt-services.com",
]

BASE_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "x-lang": "es",
}


# ==============================================================================
# Utilidades de .env y JWT / PKCE
# ==============================================================================

def load_dotenv(path: Path) -> None:
    """Carga variables desde .env sin sobrescribir las ya definidas en el sistema."""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


def upsert_dotenv(path: Path, updates: dict[str, str]) -> None:
    """Crea o actualiza claves concretas dentro de .env conservando el resto."""
    lines: list[str] = []
    if path.is_file():
        lines = path.read_text(encoding="utf-8").splitlines()

    remaining = dict(updates)
    new_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in remaining:
                new_lines.append(f"{key}={remaining.pop(key)}")
                continue
        new_lines.append(line)

    if remaining:
        if new_lines and new_lines[-1].strip() != "":
            new_lines.append("")
        for key, value in remaining.items():
            new_lines.append(f"{key}={value}")

    path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")


def clean_token(raw_token: str) -> str:
    """Limpia espacios y el prefijo 'Bearer ' si el usuario lo pegó incluido."""
    token = (raw_token or "").strip()
    if token.lower().startswith("bearer "):
        token = token[7:].strip()
    return token


def is_placeholder(value: str) -> bool:
    lowered = value.strip().lower()
    return (
        not lowered
        or lowered.startswith("pega_aqui")
        or lowered.startswith("tu_")
        or lowered == "changeme"
    )


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


def jwt_exp(token: str) -> int | None:
    """Devuelve la fecha de caducidad (timestamp) de un JWT si es legible."""
    try:
        payload = json.loads(_b64url_decode(token.split(".")[1]))
        exp = payload.get("exp")
        return int(exp) if exp is not None else None
    except Exception:
        return None


def make_pkce() -> tuple[str, str]:
    verifier = _b64url(secrets.token_bytes(64))
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


def build_authorize_url(code_challenge: str, state: str) -> str:
    params = {
        "p": SIGNIN_POLICY,
        "client_id": OAUTH_CLIENT_ID,
        "response_type": "code",
        "redirect_uri": OAUTH_REDIRECT_URI,
        "scope": OAUTH_SCOPE,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "state": state,
        "nonce": state,
    }
    return f"{AUTHORIZE_ENDPOINT}?{urllib.parse.urlencode(params)}"


def extract_auth_code(pasted: str) -> str:
    """Acepta la URL completa authredirect://... o directamente el código."""
    cleaned = pasted.strip().strip('"').strip("'")
    if "code=" in cleaned:
        query = cleaned.split("?", 1)[1] if "?" in cleaned else cleaned
        params = urllib.parse.parse_qs(query)
        if "code" in params and params["code"]:
            return params["code"][0]
    return cleaned


def post_oauth_token(body: dict[str, str]) -> dict[str, Any]:
    """Intercambia un código o refresh_token contra el servidor de LaLiga."""
    url = f"{TOKEN_ENDPOINT}?p={SIGNIN_POLICY}"
    data = urllib.parse.urlencode(body).encode("ascii")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")[:400]
        if err.code == 400 and ("invalid_grant" in detail or "AADB2C90090" in detail):
            if body.get("grant_type") == "authorization_code":
                raise PermissionError(
                    "El código de inicio de sesión ha caducado o ya se usó. "
                    "Vuelve a ejecutar 'python fetch_league.py --login' y pega la URL nada más copiarla. "
                    "(Si Google se quedó colgado al elegir cuenta, prueba en una ventana de Incógnito.)"
                ) from err
            raise PermissionError(
                "Tu sesión de LaLiga (refresh_token) ha caducado. "
                "Vuelve a ejecutar 'python fetch_league.py --login' para reconectar tu cuenta."
            ) from err
        raise RuntimeError(f"Error OAuth ({err.code}): {detail}") from err


def run_login_start(open_browser: bool = True) -> str:
    """Genera el enlace oficial de login de LaLiga y guarda el verificador PKCE."""
    verifier, challenge = make_pkce()
    state = secrets.token_urlsafe(16)
    PKCE_PATH.write_text(
        json.dumps({"code_verifier": verifier, "state": state}, indent=2),
        encoding="utf-8",
    )
    url = build_authorize_url(challenge, state)
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    return url


def run_login_finish(pasted_redirect: str) -> dict[str, str]:
    """Canjea la URL authredirect://... por los tokens reales y los guarda en .env."""
    if not PKCE_PATH.is_file():
        raise RuntimeError(
            "Falta el paso previo de login (.pkce.json). "
            "Ejecuta primero 'python fetch_league.py --login'."
        )
    pkce = json.loads(PKCE_PATH.read_text(encoding="utf-8"))
    code = extract_auth_code(pasted_redirect)
    if not code:
        raise RuntimeError("No se encontró ningún 'code=' en el texto pegado.")

    tokens = post_oauth_token(
        {
            "grant_type": "authorization_code",
            "client_id": OAUTH_CLIENT_ID,
            "code": code,
            "redirect_uri": OAUTH_REDIRECT_URI,
            "code_verifier": pkce["code_verifier"],
            "scope": OAUTH_SCOPE,
        }
    )

    try:
        PKCE_PATH.unlink(missing_ok=True)
    except Exception:
        pass

    access_token = clean_token(tokens.get("access_token") or tokens.get("id_token") or "")
    refresh_token = (tokens.get("refresh_token") or "").strip()

    if not access_token:
        raise RuntimeError("LaLiga no devolvió un token de sesión válido.")

    updates: dict[str, str] = {"LALIGA_TOKEN": access_token}
    if refresh_token:
        updates["LALIGA_REFRESH_TOKEN"] = refresh_token
    if not ENV_PATH.is_file():
        updates.setdefault("LEAGUE_ID", "")

    upsert_dotenv(ENV_PATH, updates)
    return {"access_token": access_token, "refresh_token": refresh_token}


def run_interactive_login() -> int:
    """Asistente paso a paso para iniciar sesión en LaLiga desde el navegador del PC."""
    print("=" * 72)
    print("🔐 INICIO DE SESIÓN EN LALIGA FANTASY DESDE EL PC")
    print("=" * 72)
    url = run_login_start(open_browser=True)
    print(
        "\n1. Se debería haber abierto tu navegador con la pantalla oficial de LaLiga.\n"
        "   Si no se abrió (o prefieres usar modo Incógnito), copia y abre este enlace:\n"
    )
    print(url)
    print(
        "\n2. ANTES de iniciar sesión en esa pestaña, pulsa F12 -> pestaña 'Red' (Network).\n"
        "3. Inicia sesión normalmente (Google, Apple o correo/contraseña).\n"
        "4. Al terminar, el navegador intentará abrir una dirección que empieza por:\n"
        "      authredirect://com.lfp.laligafantasy?code=...\n"
        "   (Aparecerá en rojo o cancelada en la pestaña Red, o en la barra de direcciones.\n"
        "    Haz clic derecho sobre ella -> Copiar -> Copiar dirección del enlace.)\n"
    )

    try:
        pasted = input("5. Pega aquí esa dirección completa (o solo el código) y pulsa ENTER:\n> ").strip()
    except (EOFError, KeyboardInterrupt):
        print("\n⏹️  Inicio de sesión cancelado.")
        return 1

    if not pasted:
        print("❌ No pegaste ninguna URL. Vuelve a intentarlo.")
        return 1

    result = run_login_finish(pasted)
    print("\n✅ ¡Sesión iniciada con éxito y guardada en tu archivo privado '.env'!")
    if result["refresh_token"]:
        print("   • Se guardó tu LALIGA_REFRESH_TOKEN (renueva la sesión sola durante ~90 días).")
    print("\n🔎 Ahora busco tus ligas para que veas tu LEAGUE_ID...")

    client = FantasyClient(
        token=result["access_token"],
        refresh_token=result["refresh_token"],
    )
    return list_leagues(client)


# ==============================================================================
# Cliente de la API de LaLiga Fantasy
# ==============================================================================

class FantasyClient:
    """Cliente sencillo para la API no oficial de LaLiga Fantasy."""

    def __init__(
        self,
        token: str = "",
        refresh_token: str = "",
        api_base: str = "",
        debug: bool = False,
        persist_env: bool = True,
    ) -> None:
        self.token = clean_token(token)
        self.refresh_token = refresh_token.strip()
        self.debug = debug
        self.persist_env = persist_env
        self.debug_log: dict[str, Any] = {}
        self._refreshed = False

        hosts: list[str] = []
        if api_base.strip():
            hosts.append(api_base.strip().rstrip("/"))
        for host in DEFAULT_HOSTS:
            if host not in hosts:
                hosts.append(host)
        self.hosts = hosts
        self.active_host = hosts[0]

    def _headers(self) -> dict[str, str]:
        headers = dict(BASE_HEADERS)
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def is_token_expiring(self) -> bool:
        if not self.token:
            return True
        exp = jwt_exp(self.token)
        if exp is None:
            return False
        return time.time() > (exp - 120)

    def try_refresh_token(self) -> bool:
        """Renueva el token usando el refresh_token de Azure B2C."""
        if self._refreshed or not self.refresh_token:
            return False
        self._refreshed = True
        print("🔄 Renovando token de sesión con LALIGA_REFRESH_TOKEN...")
        try:
            tokens = post_oauth_token(
                {
                    "grant_type": "refresh_token",
                    "refresh_token": self.refresh_token,
                    "client_id": OAUTH_CLIENT_ID,
                    "scope": OAUTH_SCOPE,
                }
            )
        except Exception as exc:
            print(f"⚠️  No se pudo renovar el token automáticamente: {exc}")
            return False

        new_token = clean_token(tokens.get("access_token") or tokens.get("id_token") or "")
        if not new_token:
            print("⚠️  La respuesta de renovación no incluía un token válido.")
            return False

        self.token = new_token
        new_rt = (tokens.get("refresh_token") or "").strip()
        if new_rt:
            self.refresh_token = new_rt

        # En local (si existe .env) guardamos el token renovado para futuras ejecuciones
        if self.persist_env and ENV_PATH.is_file() and not os.environ.get("GITHUB_ACTIONS"):
            updates = {"LALIGA_TOKEN": self.token}
            if new_rt:
                updates["LALIGA_REFRESH_TOKEN"] = new_rt
            upsert_dotenv(ENV_PATH, updates)

        print("✅ Token renovado correctamente.")
        return True

    def ensure_fresh_token(self) -> None:
        if self.is_token_expiring() and self.refresh_token:
            self.try_refresh_token()

    def get_json(self, path: str, allow_not_found: bool = False) -> Any:
        """Realiza una petición GET y devuelve el JSON decodificado."""
        self.ensure_fresh_token()
        if not path.startswith("/"):
            path = "/" + path

        hosts_to_try = [self.active_host] + [h for h in self.hosts if h != self.active_host]
        last_error: Exception | None = None

        for host in hosts_to_try:
            url = f"{host}{path}"
            req = urllib.request.Request(url, headers=self._headers(), method="GET")
            try:
                with urllib.request.urlopen(req, timeout=25) as resp:
                    self.active_host = host
                    raw = resp.read().decode("utf-8")
                    data = json.loads(raw) if raw.strip() else None
                    if self.debug:
                        self.debug_log[path] = data
                    return data
            except urllib.error.HTTPError as err:
                body = ""
                try:
                    body = err.read().decode("utf-8", errors="replace")[:300]
                except Exception:
                    pass

                if err.code == 401:
                    if self.try_refresh_token():
                        return self.get_json(path, allow_not_found=allow_not_found)
                    raise PermissionError(
                        "Error 401 (No autorizado): tu token ha caducado o no es válido. "
                        "Ejecuta 'python fetch_league.py --login' para iniciar sesión de nuevo."
                    ) from err

                if err.code in (400, 404, 410) and allow_not_found:
                    return None

                if err.code == 403:
                    raise PermissionError(
                        f"Error 403 (Acceso denegado) en {url}. "
                        f"Comprueba tu sesión y tu LEAGUE_ID. Detalle: {body}"
                    ) from err

                last_error = RuntimeError(f"HTTP {err.code} en {url}: {body}")
                if err.code < 500:
                    raise last_error from err
            except urllib.error.URLError as err:
                last_error = ConnectionError(f"No se pudo conectar con {host}: {err.reason}")
                continue

        if allow_not_found:
            return None
        if last_error:
            raise last_error
        return None

    def get_first_working(self, paths: list[str]) -> tuple[str, Any]:
        """Prueba varios endpoints posibles y devuelve el primero que responda."""
        for path in paths:
            data = self.get_json(path, allow_not_found=True)
            if data is not None:
                return path, data
        return "", None


# ==============================================================================
# Extracción y normalización de datos de la liga
# ==============================================================================

def cmp(tail: str) -> str:
    return f"/api/v1/competition/{COMPETITION_ID}{tail}"


def to_number(value: Any, default: float = 0) -> float:
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return value
    try:
        cleaned = str(value).replace(".", "").replace(",", ".").strip()
        return float(cleaned)
    except ValueError:
        return default


def to_int(value: Any, default: int = 0) -> int:
    return int(round(to_number(value, default)))


def extract_list(payload: Any) -> list[Any]:
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in ("data", "items", "ranking", "standings", "leagues", "teams", "elements", "content"):
            val = payload.get(key)
            if isinstance(val, list):
                return val
    return []


def parse_ranking_entry(entry: dict[str, Any], index: int) -> dict[str, Any]:
    """Normaliza una fila del ranking/equipos independientemente de la versión de API."""
    team = entry.get("team") if isinstance(entry.get("team"), dict) else {}
    manager = (
        team.get("manager")
        if isinstance(team.get("manager"), dict)
        else (entry.get("manager") if isinstance(entry.get("manager"), dict) else {})
    )
    user = entry.get("user") if isinstance(entry.get("user"), dict) else {}

    team_id = str(
        team.get("id")
        or entry.get("teamId")
        or entry.get("id")
        or f"equipo_{index + 1}"
    )
    user_id = str(
        manager.get("id")
        or user.get("id")
        or team.get("userId")
        or entry.get("userId")
        or team_id
    )
    name = (
        manager.get("managerName")
        or manager.get("name")
        or user.get("name")
        or user.get("nickname")
        or team.get("name")
        or entry.get("managerName")
        or entry.get("name")
        or f"Mánager {index + 1}"
    )
    avatar = (
        manager.get("avatar")
        or user.get("avatar")
        or team.get("avatar")
        or entry.get("avatar")
        or ""
    )

    position = to_int(
        entry.get("position")
        or entry.get("rank")
        or entry.get("ranking")
        or team.get("position")
        or (index + 1),
        index + 1,
    )
    prev_pos_raw = entry.get("previousPosition")
    prev_position = to_int(prev_pos_raw, position) if prev_pos_raw is not None else position
    points = to_int(
        entry.get("points")
        if entry.get("points") is not None
        else (
            team.get("teamPoints")
            if team.get("teamPoints") is not None
            else (
                entry.get("teamPoints")
                if entry.get("teamPoints") is not None
                else entry.get("totalPoints", 0)
            )
        )
    )
    team_value = to_int(
        team.get("teamValue")
        if team.get("teamValue") is not None
        else (
            entry.get("teamValue")
            if entry.get("teamValue") is not None
            else entry.get("value", 0)
        )
    )

    return {
        "posicion": position,
        "posicion_anterior": prev_position,
        "equipo_id": team_id,
        "usuario_id": user_id,
        "manager": str(name).strip(),
        "avatar": str(avatar).strip() if avatar else "",
        "puntos": points,
        "valor_plantilla": team_value,
    }


def list_leagues(client: FantasyClient) -> int:
    """Lista las ligas del usuario para encontrar fácilmente el LEAGUE_ID."""
    print("🔎 Buscando tus ligas en LaLiga Fantasy...")
    used_path, payload = client.get_first_working(
        [
            cmp("/leagues?x-lang=es"),
            "/api/v4/leagues?x-lang=es",
            "/api/v3/leagues?x-lang=es",
        ]
    )
    leagues = extract_list(payload)
    if not leagues:
        print("⚠️  No se encontraron ligas con esta cuenta.")
        return 1

    print(f"\n✅ Se encontraron {len(leagues)} liga(s) (vía {used_path}):\n")
    for idx, league in enumerate(leagues, start=1):
        if not isinstance(league, dict):
            continue
        lid = league.get("id", "desconocido")
        name = league.get("name", "Sin nombre")
        members = league.get("managersCount") or league.get("teamsCount") or ""
        extra = f" ({members} participantes)" if members else ""
        print(f"  {idx}. {name}{extra}")
        print(f"     LEAGUE_ID = {lid}\n")

    print("👉 Copia el LEAGUE_ID de tu liga privada, pégalo en '.env' y ejecuta:")
    print("   python fetch_league.py")
    return 0


def detect_league_name_and_week(
    client: FantasyClient, league_id: str
) -> tuple[str, int]:
    """Obtiene el nombre de la liga y la jornada actual si la API la expone."""
    league_name = f"Liga {league_id}"
    current_week = 0

    _, leagues_payload = client.get_first_working(
        [
            cmp("/leagues?x-lang=es"),
            "/api/v4/leagues?x-lang=es",
            "/api/v3/leagues?x-lang=es",
        ]
    )
    for league in extract_list(leagues_payload):
        if isinstance(league, dict) and str(league.get("id")) == str(league_id):
            if league.get("name"):
                league_name = str(league["name"]).strip()
            for key in ("currentWeek", "week", "currentRound", "round"):
                if league.get(key):
                    current_week = max(current_week, to_int(league.get(key)))
            break

    _, week_payload = client.get_first_working(
        [
            cmp("/week/current?x-lang=es"),
            cmp("/game?x-lang=es"),
            "/api/v3/game?x-lang=es",
            "/api/v4/game?x-lang=es",
        ]
    )
    if isinstance(week_payload, dict):
        is_live = bool(week_payload.get("isLive"))
        week_num = to_int(week_payload.get("weekNumber") or week_payload.get("currentWeek") or 0)
        prev_week = to_int(week_payload.get("previousWeek") or 0)
        if is_live and week_num > 0:
            current_week = max(current_week, week_num)
        elif prev_week > 0:
            current_week = max(current_week, prev_week)
        elif week_num > 0:
            current_week = max(current_week, week_num)

    return league_name, current_week


def fetch_team_value_fallback(
    client: FantasyClient, league_id: str, team_id: str
) -> int:
    """Consulta la ficha individual del equipo si el ranking no traía valor de plantilla."""
    _, payload = client.get_first_working(
        [
            cmp(f"/leagues/{league_id}/teams/{team_id}?x-lang=es"),
            f"/api/v3/leagues/{league_id}/teams/{team_id}?x-lang=es",
            f"/api/v4/leagues/{league_id}/teams/{team_id}?x-lang=es",
        ]
    )
    if not isinstance(payload, dict):
        return 0
    if payload.get("teamValue") is not None:
        return to_int(payload.get("teamValue"))
    if isinstance(payload.get("team"), dict) and payload["team"].get("teamValue") is not None:
        return to_int(payload["team"].get("teamValue"))

    players = payload.get("players") or payload.get("teamPlayers") or []
    if isinstance(players, list) and players:
        total = 0
        for p in players:
            if not isinstance(p, dict):
                continue
            master = p.get("playerMaster") if isinstance(p.get("playerMaster"), dict) else p
            total += to_int(master.get("marketValue") or p.get("marketValue") or 0)
        return total
    return 0


def fetch_weekly_rankings(
    client: FantasyClient, league_id: str, max_week_hint: int
) -> dict[int, list[dict[str, Any]]]:
    """Descarga los puntos de cada jornada jugada (de la 1 hasta la actual)."""
    weekly_data: dict[int, list[dict[str, Any]]] = {}
    upper_limit = min(max_week_hint, 38) if max_week_hint > 0 else 38
    consecutive_empty = 0

    print("📅 Descargando puntuaciones por jornada...")
    for week in range(1, upper_limit + 1):
        _, payload = client.get_first_working(
            [
                cmp(f"/leagues/{league_id}/standing/{week}?x-lang=es"),
                f"/api/v5/leagues/{league_id}/ranking/{week}?x-lang=es",
                f"/api/v4/leagues/{league_id}/ranking/{week}?x-lang=es",
                f"/api/v3/leagues/{league_id}/standing/{week}?x-lang=es",
            ]
        )
        rows = extract_list(payload)
        parsed = [
            parse_ranking_entry(item, idx)
            for idx, item in enumerate(rows)
            if isinstance(item, dict)
        ]

        has_points = any(r["puntos"] != 0 for r in parsed)
        if parsed and (has_points or week <= max_week_hint):
            weekly_data[week] = parsed
            consecutive_empty = 0
            print(f"   ✓ Jornada {week} descargada ({len(parsed)} equipos)")
        else:
            consecutive_empty += 1
            if max_week_hint == 0 and consecutive_empty >= 2:
                break

        time.sleep(0.12)

    return weekly_data


def build_datos_json(client: FantasyClient, league_id: str) -> dict[str, Any]:
    """Construye la estructura limpia y completa que consumirá la web."""
    print(f"🏟️  Conectando con la liga {league_id}...")
    league_name, current_week = detect_league_name_and_week(client, league_id)
    print(f"📋 Liga detectada: {league_name}")

    used_path, ranking_payload = client.get_first_working(
        [
            cmp(f"/leagues/{league_id}/standing?x-lang=es"),
            f"/api/v5/leagues/{league_id}/ranking?x-lang=es",
            f"/api/v4/leagues/{league_id}/ranking?x-lang=es",
            cmp(f"/leagues/{league_id}/teams?x-lang=es"),
            f"/api/v3/leagues/{league_id}/ranking?x-lang=es",
        ]
    )
    ranking_rows = extract_list(ranking_payload)
    if not ranking_rows:
        raise RuntimeError(
            f"No se pudo obtener la clasificación de la liga '{league_id}'. "
            "Comprueba que el LEAGUE_ID es correcto ejecutando: python fetch_league.py --listar-ligas"
        )

    print(f"🏆 Clasificación general descargada ({len(ranking_rows)} equipos, vía {used_path})")

    standings = [
        parse_ranking_entry(item, idx)
        for idx, item in enumerate(ranking_rows)
        if isinstance(item, dict)
    ]

    # Completar valor de plantilla si algún equipo vino a 0
    missing_values = [s for s in standings if s["valor_plantilla"] <= 0]
    if missing_values:
        print("💶 Consultando valores de plantilla por equipo...")
        for team in missing_values:
            val = fetch_team_value_fallback(client, league_id, team["equipo_id"])
            if val > 0:
                team["valor_plantilla"] = val
            time.sleep(0.12)

    weekly = fetch_weekly_rankings(client, league_id, current_week)
    jornadas = sorted(weekly.keys())

    points_by_team: dict[str, dict[int, int]] = {}
    points_by_name: dict[str, dict[int, int]] = {}
    for week, rows in weekly.items():
        for row in rows:
            points_by_team.setdefault(row["equipo_id"], {})[week] = row["puntos"]
            points_by_name.setdefault(row["manager"].lower(), {})[week] = row["puntos"]

    standings.sort(key=lambda x: (-x["puntos"], x["posicion"]))

    clasificacion_final: list[dict[str, Any]] = []
    for pos, team in enumerate(standings, start=1):
        team_weeks = (
            points_by_team.get(team["equipo_id"])
            or points_by_name.get(team["manager"].lower())
            or {}
        )
        puntos_por_jornada: dict[str, int] = {}
        puntos_acumulados: dict[str, int] = {}
        acumulado = 0
        for j in jornadas:
            pts = int(team_weeks.get(j, 0))
            acumulado += pts
            puntos_por_jornada[str(j)] = pts
            puntos_acumulados[str(j)] = acumulado

        ultima_jornada_pts = (
            puntos_por_jornada.get(str(jornadas[-1]), 0) if jornadas else 0
        )
        valores_jornadas = list(puntos_por_jornada.values())
        media_jornada = (
            round(sum(valores_jornadas) / len(valores_jornadas), 1)
            if valores_jornadas
            else 0.0
        )
        mejor_jornada = max(valores_jornadas) if valores_jornadas else 0
        pos_anterior = team.get("posicion_anterior", pos)

        clasificacion_final.append(
            {
                "posicion": pos,
                "posicion_anterior": pos_anterior,
                "cambio_posicion": pos_anterior - pos,
                "equipo_id": team["equipo_id"],
                "usuario_id": team["usuario_id"],
                "manager": team["manager"],
                "avatar": team["avatar"],
                "puntos_totales": team["puntos"],
                "valor_plantilla": team["valor_plantilla"],
                "puntos_ultima_jornada": ultima_jornada_pts,
                "media_por_jornada": media_jornada,
                "mejor_jornada": mejor_jornada,
                "puntos_por_jornada": puntos_por_jornada,
                "puntos_acumulados": puntos_acumulados,
            }
        )

    return {
        "meta": {
            "liga_id": str(league_id),
            "liga_nombre": league_name,
            "actualizado_en": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "ultima_jornada": jornadas[-1] if jornadas else current_week,
            "total_participantes": len(clasificacion_final),
        },
        "jornadas": jornadas,
        "clasificacion": clasificacion_final,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Descarga los datos de tu liga privada de LaLiga Fantasy en datos.json"
    )
    parser.add_argument(
        "--login",
        action="store_true",
        help="Asistente para iniciar sesión en LaLiga desde tu navegador del PC y guardar .env",
    )
    parser.add_argument(
        "--login-url",
        action="store_true",
        help="Paso 1 de login: imprime el enlace oficial para iniciar sesión",
    )
    parser.add_argument(
        "--login-code",
        metavar="URL_O_CODIGO",
        help="Paso 2 de login: canjea la URL authredirect://... por tus tokens y los guarda en .env",
    )
    parser.add_argument(
        "--listar-ligas",
        action="store_true",
        help="Muestra todas tus ligas con su LEAGUE_ID para copiarlo en .env",
    )
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Guarda las respuestas crudas de la API en debug_api.json (ignorado por Git)",
    )
    args = parser.parse_args()

    try:
        if args.login:
            return run_interactive_login()

        if args.login_url:
            url = run_login_start(open_browser=False)
            print("🔗 Abre este enlace en tu navegador (preferiblemente en modo Incógnito):\n")
            print(url)
            print(
                "\n👉 Cuando inicies sesión, copia la URL 'authredirect://com.lfp.laligafantasy?code=...' "
                "y ejecuta:\n   python fetch_league.py --login-code \"PEGA_AQUI_LA_URL\""
            )
            return 0

        if args.login_code:
            result = run_login_finish(args.login_code)
            print("✅ ¡Tokens guardados correctamente en '.env'!")
            client = FantasyClient(
                token=result["access_token"],
                refresh_token=result["refresh_token"],
            )
            return list_leagues(client)
    except (PermissionError, ConnectionError, RuntimeError) as exc:
        print(f"\n❌ {exc}")
        return 1

    load_dotenv(ENV_PATH)

    token = clean_token(os.environ.get("LALIGA_TOKEN", ""))
    refresh_token = os.environ.get("LALIGA_REFRESH_TOKEN", "").strip()
    api_base = os.environ.get("LALIGA_API_BASE", "").strip()
    league_id = os.environ.get("LEAGUE_ID", "").strip()

    if is_placeholder(token) and is_placeholder(refresh_token):
        print("❌ Todavía no has iniciado sesión en LaLiga Fantasy.")
        print("   Ejecuta este comando para conectarte desde el navegador de tu PC:")
        print("   👉 python fetch_league.py --login")
        return 1

    client = FantasyClient(
        token="" if is_placeholder(token) else token,
        refresh_token="" if is_placeholder(refresh_token) else refresh_token,
        api_base=api_base,
        debug=args.debug,
    )

    try:
        client.ensure_fresh_token()
        if not client.token:
            print("❌ No se pudo obtener un token válido. Ejecuta: python fetch_league.py --login")
            return 1

        if args.listar_ligas or is_placeholder(league_id):
            if not args.listar_ligas:
                print("ℹ️  No has rellenado LEAGUE_ID todavía. Te muestro tus ligas disponibles:")
            return list_leagues(client)

        datos = build_datos_json(client, league_id)
        OUTPUT_PATH.write_text(
            json.dumps(datos, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        print(f"\n🎉 ¡Listo! Se ha guardado '{OUTPUT_PATH.name}' correctamente.")
        print(f"   • Liga: {datos['meta']['liga_nombre']}")
        print(f"   • Participantes: {datos['meta']['total_participantes']}")
        print(f"   • Jornadas registradas: {len(datos['jornadas'])}")
        return 0

    except (PermissionError, ConnectionError, RuntimeError) as exc:
        print(f"\n❌ {exc}")
        return 1
    finally:
        if args.debug and client.debug_log:
            DEBUG_PATH.write_text(
                json.dumps(client.debug_log, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            print(f"🛠️  Respuestas crudas guardadas en '{DEBUG_PATH.name}'.")


if __name__ == "__main__":
    raise SystemExit(main())
