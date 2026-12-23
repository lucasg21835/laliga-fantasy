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
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import math
import os
import random
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timedelta, timezone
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
HISTORY_OUTPUT_PATH = BASE_DIR / "historial_mercado.json"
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


POSITION_LABELS = {
    1: "POR",
    2: "DEF",
    3: "MED",
    4: "DEL",
    5: "ENT",
}

CLUB_NAMES = {
    2: "Atlético",
    3: "Athletic",
    4: "Barcelona",
    5: "Betis",
    6: "Celta",
    7: "Elche",
    8: "Espanyol",
    9: "Getafe",
    11: "Levante",
    12: "Málaga",
    13: "Osasuna",
    14: "Rayo",
    15: "Real Madrid",
    16: "Real Sociedad",
    17: "Sevilla",
    18: "Valencia",
    20: "Villarreal",
    21: "Alavés",
    26: "Deportivo",
    49: "Racing",
}

INACTIVE_BETTING_IDS = {"37291780"}
INACTIVE_BETTING_PREFIXES = ("ALEXSZ",)
INITIAL_BETTING_COINS = 1000
WEEKLY_STIPEND_COINS = 200


def is_active_for_betting(team: dict[str, Any]) -> bool:
    if str(team.get("equipo_id", "")) in INACTIVE_BETTING_IDS:
        return False
    name = str(team.get("manager", "")).strip().upper()
    return not any(name.startswith(p) for p in INACTIVE_BETTING_PREFIXES)


class SupabaseAdminClient:
    """Cliente ligero (sin librerías externas) para la API REST de Supabase."""

    def __init__(self, url: str, service_key: str) -> None:
        self.url = url.strip().rstrip("/")
        self.key = service_key.strip()

    def _headers(self, prefer: str = "") -> dict[str, str]:
        headers = {
            "apikey": self.key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        # Las claves legacy (JWT) usan Authorization Bearer; las nuevas sb_secret_ solo apikey
        if self.key.startswith("eyJ"):
            headers["Authorization"] = f"Bearer {self.key}"
        if prefer:
            headers["Prefer"] = prefer
        return headers

    def request(
        self,
        method: str,
        endpoint: str,
        payload: Any = None,
        prefer: str = "",
    ) -> Any:
        url = f"{self.url}/rest/v1/{endpoint.lstrip('/')}"
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(
            url, data=body, headers=self._headers(prefer=prefer), method=method
        )
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else None
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", errors="replace")[:400]
            raise RuntimeError(f"Supabase {method} {endpoint} -> HTTP {err.code}: {detail}") from err

    def select(self, table: str, query: str = "") -> list[dict[str, Any]]:
        ep = f"{table}?{query}" if query else table
        res = self.request("GET", ep)
        return res if isinstance(res, list) else []

    def upsert(self, table: str, rows: list[dict[str, Any]], on_conflict: str) -> Any:
        if not rows:
            return None
        return self.request(
            "POST",
            f"{table}?on_conflict={urllib.parse.quote(on_conflict)}",
            payload=rows,
            prefer="resolution=merge-duplicates,return=representation",
        )

    def patch(self, table: str, filter_query: str, payload: dict[str, Any]) -> Any:
        return self.request(
            "PATCH",
            f"{table}?{filter_query}",
            payload=payload,
            prefer="return=representation",
        )


def _prob_to_odds(prob: float, margin: float = 0.96, low: float = 1.30, high: float = 12.00) -> float:
    safe_p = max(0.02, min(0.95, prob))
    return round(max(low, min(high, margin / safe_p)), 2)


def _compute_squad_signal(team: dict[str, Any], avg_team_val: float, league_mean_pts: float) -> float:
    """Combina titulares disponibles/sanos (55%) y valor relativo de plantilla (45%)."""
    plantilla = team.get("plantilla") or []
    avail_scores: list[float] = []
    for p in plantilla:
        if not isinstance(p, dict):
            continue
        estado = str(p.get("estado") or "ok").lower()
        if estado == "ok":
            mult = 1.0
        elif estado == "doubtful":
            mult = 0.55
        else:
            # injured / suspended
            mult = 0.0
        media = float(p.get("media") or 0.0)
        if media <= 0 and float(p.get("puntos") or 0) > 0:
            media = float(p["puntos"]) / 15.0
        if mult > 0:
            avail_scores.append(max(1.5, media) * mult)

    avail_scores.sort(reverse=True)
    top11 = avail_scores[:11]
    if len(top11) < 11:
        # Si todavía tiene huecos por fichar antes del cierre, rellena con media conservadora
        missing = 11 - len(top11)
        top11.extend([3.2] * missing)
    projected_xi = sum(top11)

    team_val = max(10_000_000.0, float(team.get("valor_plantilla") or avg_team_val or 200_000_000.0))
    val_ratio = team_val / max(10_000_000.0, avg_team_val)
    # Potencia suave (0.28) para premiar grandes plantillas sin exagerar extremos
    value_scaled_pts = league_mean_pts * (val_ratio ** 0.28)

    if plantilla:
        return 0.55 * projected_xi + 0.45 * value_scaled_pts
    return value_scaled_pts


def build_markets_for_week(
    datos: dict[str, Any],
    target_week: int,
    closes_at: str,
    simulations: int = 10_000,
) -> list[dict[str, Any]]:
    """
    Simulador Monte Carlo (10.000 jornadas) para calcular cuotas coherentes en los 4 mercados:
      - 40% forma reciente real (últimas 5 jornadas jugadas sin ceros de saldo negativo)
      - 30% media real de temporada (sin ceros)
      - 30% potencial de plantilla actual (titulares sanos + valor de mercado)
      - Volatilidad real (desviación típica) y riesgo histórico de hacer 0 puntos
      - Margen reducido al 4% (0.96)
    """
    jornadas = datos.get("jornadas") or []
    active = [t for t in datos.get("clasificacion", []) if is_active_for_betting(t)]
    if len(active) < 2:
        return []

    # 1. Calcular medias limpias (sin ceros), volatilidad y probabilidad de 0
    clean_stats: dict[str, dict[str, float]] = {}
    all_clean_means: list[float] = []
    team_vals: list[float] = []

    for t in active:
        tid = str(t["equipo_id"])
        all_scores = [int(t.get("puntos_por_jornada", {}).get(str(j), 0)) for j in jornadas]
        nonzero = [s for s in all_scores if s > 0]
        zeros = sum(1 for s in all_scores if s == 0)

        season_mean = (sum(nonzero) / len(nonzero)) if nonzero else 42.0
        recent_nz = nonzero[-5:]
        recent_mean = (sum(recent_nz) / len(recent_nz)) if recent_nz else season_mean

        if len(nonzero) >= 2:
            var = sum((s - season_mean) ** 2 for s in nonzero) / len(nonzero)
            sigma = max(9.0, min(22.0, math.sqrt(var)))
        else:
            sigma = 14.0

        # Riesgo suavizado de hacer 0 (saldo negativo)
        p_zero = min(0.22, (zeros + 0.15) / (max(1, len(all_scores)) + 6.0))

        clean_stats[tid] = {
            "season_mean": season_mean,
            "recent_mean": recent_mean,
            "sigma": sigma,
            "p_zero": p_zero,
        }
        all_clean_means.append(season_mean)
        team_vals.append(float(t.get("valor_plantilla") or 0))

    league_mean_pts = sum(all_clean_means) / len(all_clean_means)
    avg_team_val = (sum(team_vals) / len(team_vals)) if any(team_vals) else 200_000_000.0

    # 2. Calcular puntuación esperada (mu) incorporando calidad de plantilla actual
    profiles: dict[str, dict[str, float]] = {}
    for t in active:
        tid = str(t["equipo_id"])
        st = clean_stats[tid]
        squad_sig = _compute_squad_signal(t, avg_team_val, league_mean_pts)
        mu = 0.40 * st["recent_mean"] + 0.30 * st["season_mean"] + 0.30 * squad_sig
        profiles[tid] = {
            "mu": mu,
            "sigma": st["sigma"],
            "p_zero": st["p_zero"],
            "squad_sig": squad_sig,
        }

    # 3. Elegir Duelo destacado 1 vs 1 (rota entre rivales cercanos)
    ordered = sorted(active, key=lambda x: x["posicion"])
    pair_candidates = []
    for i in range(len(ordered) - 1):
        pair_candidates.append((ordered[i], ordered[i + 1]))
    if len(ordered) >= 3:
        pair_candidates.append((ordered[0], ordered[2]))
    if len(ordered) >= 4:
        pair_candidates.append((ordered[1], ordered[3]))
    team_a, team_b = pair_candidates[target_week % len(pair_candidates)]
    tid_a = str(team_a["equipo_id"])
    tid_b = str(team_b["equipo_id"])

    # 4. Simulación Monte Carlo determinista (10.000 jornadas)
    league_seed_part = sum(ord(ch) for ch in str(datos.get("meta", {}).get("liga_id", "1")))
    rng = random.Random(league_seed_part * 10_000 + target_week)

    tids = [str(t["equipo_id"]) for t in active]
    mvp_hits = {tid: 0 for tid in tids}
    paga_hits = {tid: 0 for tid in tids}
    duelo_wins_a = 0
    duelo_wins_b = 0
    sim_max_scores: list[int] = []

    for _ in range(simulations):
        sim_scores: dict[str, int] = {}
        hi = -1
        lo = 10_000
        for tid in tids:
            pr = profiles[tid]
            if rng.random() < pr["p_zero"]:
                sc = 0
            else:
                sc = max(1, int(round(rng.gauss(pr["mu"], pr["sigma"]))))
            sim_scores[tid] = sc
            if sc > hi:
                hi = sc
            if sc < lo:
                lo = sc

        sim_max_scores.append(hi)
        for tid, sc in sim_scores.items():
            if sc == hi:
                mvp_hits[tid] += 1
            if sc == lo:
                paga_hits[tid] += 1

        if sim_scores[tid_a] > sim_scores[tid_b]:
            duelo_wins_a += 1
        elif sim_scores[tid_b] > sim_scores[tid_a]:
            duelo_wins_b += 1

    # 5. Convertir frecuencias simuladas a cuotas (margen 4% -> 0.96)
    mvp_odds = {
        tid: _prob_to_odds(mvp_hits[tid] / simulations, margin=0.96, low=1.55, high=12.00)
        for tid in tids
    }
    mvp_options = [
        {"key": str(t["equipo_id"]), "label": t["manager"], "odds": mvp_odds[str(t["equipo_id"])]}
        for t in sorted(active, key=lambda x: mvp_odds[str(x["equipo_id"])])
    ]

    paga_odds = {
        tid: _prob_to_odds(paga_hits[tid] / simulations, margin=0.96, low=1.55, high=12.00)
        for tid in tids
    }
    paga_options = [
        {"key": str(t["equipo_id"]), "label": t["manager"], "odds": paga_odds[str(t["equipo_id"])]}
        for t in sorted(active, key=lambda x: paga_odds[str(x["equipo_id"])])
    ]

    decisive_duels = max(1, duelo_wins_a + duelo_wins_b)
    p_a = duelo_wins_a / decisive_duels
    p_b = duelo_wins_b / decisive_duels
    duelo_options = [
        {"key": tid_a, "label": f"Gana {team_a['manager']}", "odds": _prob_to_odds(p_a, margin=0.96, low=1.25, high=4.50)},
        {"key": tid_b, "label": f"Gana {team_b['manager']}", "odds": _prob_to_odds(p_b, margin=0.96, low=1.25, high=4.50)},
    ]

    # Línea de Más/Menos basada en la mediana simulada de puntuaciones máximas
    sim_max_scores.sort()
    median_hi = sim_max_scores[len(sim_max_scores) // 2]
    threshold = int(max(60, min(90, round(median_hi / 5.0) * 5)))
    p_over = sum(1 for sc in sim_max_scores if sc > threshold) / simulations
    p_under = 1.0 - p_over
    over_options = [
        {"key": "over", "label": f"Sí (más de {threshold} pts)", "odds": _prob_to_odds(p_over, margin=0.96, low=1.30, high=3.80)},
        {"key": "under", "label": f"No ({threshold} pts o menos)", "odds": _prob_to_odds(p_under, margin=0.96, low=1.30, high=3.80)},
    ]

    return [
        {
            "id": f"j{target_week}_mvp",
            "jornada": target_week,
            "market_type": "mvp",
            "title": f"🏆 MVP de la Jornada {target_week}",
            "subtitle": "¿Quién conseguirá más puntos entre los mánagers activos?",
            "options": mvp_options,
            "meta": {"modelo": "monte_carlo_10k"},
            "closes_at": closes_at,
            "status": "open",
        },
        {
            "id": f"j{target_week}_pagafantas",
            "jornada": target_week,
            "market_type": "pagafantas",
            "title": f"💸 Pagafantas de la Jornada {target_week}",
            "subtitle": "¿Quién sacará la puntuación más baja (1,50 €)? En empates ganan ambos.",
            "options": paga_options,
            "meta": {"modelo": "monte_carlo_10k"},
            "closes_at": closes_at,
            "status": "open",
        },
        {
            "id": f"j{target_week}_duelo",
            "jornada": target_week,
            "market_type": "duelo",
            "title": f"⚔️ Duelo J{target_week}: {team_a['manager']} vs {team_b['manager']}",
            "subtitle": "Quién saca más puntos esta jornada (empate exacto = devolución del 100%).",
            "options": duelo_options,
            "meta": {"team_a": tid_a, "team_b": tid_b, "modelo": "monte_carlo_10k"},
            "closes_at": closes_at,
            "status": "open",
        },
        {
            "id": f"j{target_week}_over",
            "jornada": target_week,
            "market_type": "over_under",
            "title": f"📈 ¿Alguien supera los {threshold} puntos en la J{target_week}?",
            "subtitle": f"Cuenta la mejor puntuación individual de la Jornada {target_week}.",
            "options": over_options,
            "meta": {"threshold": threshold, "modelo": "monte_carlo_10k"},
            "closes_at": closes_at,
            "status": "open",
        },
    ]


def recalculate_open_markets(
    datos: dict[str, Any],
    sb_url: str,
    sb_service_key: str,
    fantasy_client: FantasyClient | None = None,
) -> int:
    """Recalcula y actualiza en Supabase TODOS los mercados (Liga + Partidos + Jugadores) de la próxima jornada."""
    sb = SupabaseAdminClient(sb_url, sb_service_key)
    ultima_jornada = int(datos.get("meta", {}).get("ultima_jornada") or 0)
    next_info = datos.get("meta", {}).get("proxima_jornada") or {}
    next_week = int(next_info.get("numero") or (ultima_jornada + 1))
    next_closes = str(next_info.get("apertura_iso") or datetime.now(timezone.utc).isoformat(timespec="seconds"))

    existing_bets = sb.select("bets", f"jornada=eq.{next_week}&status=eq.pending&select=id")
    try:
        existing_combos = sb.select("combo_bets", f"jornada=eq.{next_week}&status=eq.pending&select=id")
    except Exception:
        existing_combos = []

    if existing_bets or existing_combos:
        print(
            f"⚠️  Ya existen apuestas pendientes en la Jornada {next_week} "
            f"({len(existing_bets)} individuales, {len(existing_combos)} combinadas). "
            "No se sobreescriben cuotas con apuestas activas."
        )
        return 1

    markets = build_markets_for_week(datos, next_week, next_closes)
    if fantasy_client:
        markets.extend(build_football_and_player_markets(fantasy_client, datos, next_week, next_closes))

    sb.upsert("betting_markets", markets, on_conflict="id")
    print(f"✅ {len(markets)} mercados actualizados para la Jornada {next_week} (Liga + Partidos + Jugadores):\n")
    for m in markets:
        opts = " · ".join(f"{o['label']} ({o['odds']:.2f})" for o in m["options"])
        print(f"   • {m['title']}")
        print(f"     {opts}\n")
    return 0


def _poisson_pmf(k: int, lam: float) -> float:
    lam = max(0.05, lam)
    return math.exp(-lam) * (lam ** k) / math.factorial(k)


def _club_name(club_id: Any) -> str:
    cid = to_int(club_id, 0)
    return CLUB_NAMES.get(cid, f"Equipo #{cid}")


def _fetch_real_calendar_and_stats(
    client: FantasyClient, played_weeks: list[int], target_week: int
) -> tuple[list[dict[str, Any]], dict[int, dict[str, float]], list[int]]:
    """
    Descarga el calendario real de LaLiga (jornadas jugadas + próxima jornada)
    para calcular la fuerza real local/visitante de cada club y obtener los partidos de target_week.
    """
    weeks_to_fetch = sorted(set(played_weeks) | {target_week})
    by_week: dict[int, list[dict[str, Any]]] = {}

    def _get_wk(wk: int) -> tuple[int, list[dict[str, Any]]]:
        raw = client.get_json(cmp(f"/calendar?weekNumber={wk}&x-lang=es"), allow_not_found=True)
        return wk, [m for m in extract_list(raw) if isinstance(m, dict)]

    with ThreadPoolExecutor(max_workers=8) as pool:
        for wk, matches in pool.map(_get_wk, weeks_to_fetch):
            by_week[wk] = matches

    # Construir tabla real y estadísticas ataque/defensa
    club_stats: dict[int, dict[str, float]] = {}

    def _ensure(cid: int) -> dict[str, float]:
        if cid not in club_stats:
            club_stats[cid] = {
                "pts": 0.0, "pj": 0.0, "gf": 0.0, "ga": 0.0,
                "h_pj": 0.0, "h_gf": 0.0, "h_ga": 0.0,
                "a_pj": 0.0, "a_gf": 0.0, "a_ga": 0.0,
                "cs": 0.0,
            }
        return club_stats[cid]

    weekly_goal_totals: list[int] = []
    for wk in played_weeks:
        wk_goals = 0
        wk_finished = 0
        for m in by_week.get(wk, []):
            ls = m.get("localScore")
            vs = m.get("visitorScore")
            if ls is None or vs is None:
                continue
            ls_i, vs_i = to_int(ls), to_int(vs)
            lid = to_int(m.get("localId"), 0)
            vid = to_int(m.get("visitorId"), 0)
            if not (lid and vid):
                continue
            wk_goals += ls_i + vs_i
            wk_finished += 1
            lc = _ensure(lid)
            vc = _ensure(vid)
            lc["pj"] += 1; lc["h_pj"] += 1; lc["gf"] += ls_i; lc["ga"] += vs_i; lc["h_gf"] += ls_i; lc["h_ga"] += vs_i
            vc["pj"] += 1; vc["a_pj"] += 1; vc["gf"] += vs_i; vc["ga"] += ls_i; vc["a_gf"] += vs_i; vc["a_ga"] += ls_i
            if vs_i == 0:
                lc["cs"] += 1
            if ls_i == 0:
                vc["cs"] += 1
            if ls_i > vs_i:
                lc["pts"] += 3
            elif vs_i > ls_i:
                vc["pts"] += 3
            else:
                lc["pts"] += 1
                vc["pts"] += 1
        if wk_finished >= 8:
            weekly_goal_totals.append(wk_goals)

    return by_week.get(target_week, []), club_stats, weekly_goal_totals


def _predict_match_poisson(
    local_id: int, visitor_id: int, club_stats: dict[int, dict[str, float]]
) -> dict[str, float]:
    """Modelo Poisson real (goles locales y visitantes) basado en las jornadas jugadas de LaLiga."""
    all_c = [c for c in club_stats.values() if c["pj"] > 0]
    avg_home_gf = (sum(c["h_gf"] for c in all_c) / max(1.0, sum(c["h_pj"] for c in all_c))) if all_c else 1.45
    avg_away_gf = (sum(c["a_gf"] for c in all_c) / max(1.0, sum(c["a_pj"] for c in all_c))) if all_c else 1.10

    lc = club_stats.get(local_id)
    vc = club_stats.get(visitor_id)
    if lc and vc and lc["h_pj"] > 0 and vc["a_pj"] > 0:
        # Suavizado bayesiano con 3 partidos de media de liga
        l_att = (lc["h_gf"] + 3 * avg_home_gf) / (lc["h_pj"] + 3)
        l_def = (lc["h_ga"] + 3 * avg_away_gf) / (lc["h_pj"] + 3)
        v_att = (vc["a_gf"] + 3 * avg_away_gf) / (vc["a_pj"] + 3)
        v_def = (vc["a_ga"] + 3 * avg_home_gf) / (vc["a_pj"] + 3)
        lam_h = max(0.35, min(3.4, (l_att / max(0.3, avg_home_gf)) * (v_def / max(0.3, avg_home_gf)) * avg_home_gf))
        lam_a = max(0.30, min(3.0, (v_att / max(0.3, avg_away_gf)) * (l_def / max(0.3, avg_away_gf)) * avg_away_gf))
    else:
        lam_h, lam_a = 1.45, 1.10

    p_home = p_draw = p_away = p_over25 = p_btts = 0.0
    for g_h in range(9):
        ph = _poisson_pmf(g_h, lam_h)
        for g_a in range(9):
            prob = ph * _poisson_pmf(g_a, lam_a)
            if g_h > g_a:
                p_home += prob
            elif g_h == g_a:
                p_draw += prob
            else:
                p_away += prob
            if g_h + g_a >= 3:
                p_over25 += prob
            if g_h >= 1 and g_a >= 1:
                p_btts += prob

    return {
        "lam_h": lam_h,
        "lam_a": lam_a,
        "p_home": p_home,
        "p_draw": p_draw,
        "p_away": p_away,
        "p_over25": p_over25,
        "p_btts": p_btts,
        "p_home_cs": math.exp(-lam_a),
        "p_away_cs": math.exp(-lam_h),
    }


def _fetch_player_detail(client: FantasyClient, player_id: str) -> dict[str, Any]:
    raw = client.get_json(cmp(f"/player/{player_id}?x-lang=es"), allow_not_found=True)
    return raw if isinstance(raw, dict) else {}


def build_football_and_player_markets(
    client: FantasyClient,
    datos: dict[str, Any],
    target_week: int,
    closes_at: str,
) -> list[dict[str, Any]]:
    """
    Genera los 8 tipos nuevos de apuestas reales (Partidos de LaLiga + Jugadores de vuestra liga):
      Partidos (6 mercados):
        - 2x 1 X 2 de los partidazos de la jornada
        - Más/Menos 2,5 goles en el partido estrella
        - Ambos equipos marcan en el partido estrella
        - Más/Menos goles totales en los 10 partidos de la jornada
        - ¿Habrá tarjeta roja en el partido estrella?
      Jugadores (5 mercados):
        - Duelo de Cracks (Jugador A vs Jugador B en puntos Fantasy)
        - 2x ¿Marca gol esta jornada? (delanteros/estrellas de vuestras plantillas)
        - Más/Menos puntos Fantasy de una estrella
        - ¿Deja su portería a cero? (portero titular de vuestra liga)
    """
    played_weeks = [int(j) for j in (datos.get("jornadas") or [])]
    matches, club_stats, weekly_goal_totals = _fetch_real_calendar_and_stats(
        client, played_weeks, target_week
    )
    if not matches:
        return []

    markets: list[dict[str, Any]] = []

    # Ordenar los 10 partidos por atractivo (suma de puntos reales de ambos equipos en la tabla)
    def _match_appeal(m: dict[str, Any]) -> tuple[int, float]:
        lid = to_int(m.get("localId"), 0)
        vid = to_int(m.get("visitorId"), 0)
        pts_sum = (club_stats.get(lid, {}).get("pts", 0.0) + club_stats.get(vid, {}).get("pts", 0.0))
        big_bonus = 20.0 if (lid in (2, 3, 4, 15, 20) or vid in (2, 3, 4, 15, 20)) else 0.0
        return (1 if m.get("featured") else 0, pts_sum + big_bonus)

    ranked_matches = sorted(matches, key=_match_appeal, reverse=True)
    top_matches = ranked_matches[:2]
    star_match = top_matches[0]

    # --- 1) 1 X 2 de los 2 partidazos de la jornada ---
    for idx, m in enumerate(top_matches, start=1):
        lid = to_int(m.get("localId"), 0)
        vid = to_int(m.get("visitorId"), 0)
        lname = _club_name(lid)
        vname = _club_name(vid)
        pred = _predict_match_poisson(lid, vid, club_stats)
        markets.append(
            {
                "id": f"j{target_week}_1x2_{idx}",
                "jornada": target_week,
                "market_type": "match_1x2",
                "title": f"🏟️ 1 X 2 · {lname} vs {vname}",
                "subtitle": f"Resultado oficial de la Jornada {target_week} de LaLiga.",
                "options": [
                    {"key": "1", "label": f"1 · {lname}", "odds": _prob_to_odds(pred["p_home"], 0.95, 1.22, 8.50)},
                    {"key": "X", "label": "X · Empate", "odds": _prob_to_odds(pred["p_draw"], 0.95, 2.40, 5.50)},
                    {"key": "2", "label": f"2 · {vname}", "odds": _prob_to_odds(pred["p_away"], 0.95, 1.25, 9.50)},
                ],
                "meta": {
                    "category": "partidos",
                    "match_id": str(m.get("id") or ""),
                    "local_id": lid,
                    "visitor_id": vid,
                    "local_name": lname,
                    "visitor_name": vname,
                },
                "closes_at": closes_at,
                "status": "open",
            }
        )

    # --- 2 y 3) Más/Menos 2,5 goles + Ambos marcan + Tarjeta roja en el partido estrella ---
    s_lid = to_int(star_match.get("localId"), 0)
    s_vid = to_int(star_match.get("visitorId"), 0)
    s_lname = _club_name(s_lid)
    s_vname = _club_name(s_vid)
    s_pred = _predict_match_poisson(s_lid, s_vid, club_stats)

    markets.append(
        {
            "id": f"j{target_week}_goles_estrella",
            "jornada": target_week,
            "market_type": "match_over25",
            "title": f"🥅 Más / Menos 2,5 goles · {s_lname} vs {s_vname}",
            "subtitle": "Cuenta el total de goles sumados entre ambos equipos en el partido.",
            "options": [
                {"key": "over", "label": "Más de 2,5 goles (3+)", "odds": _prob_to_odds(s_pred["p_over25"], 0.96, 1.30, 3.60)},
                {"key": "under", "label": "Menos de 2,5 goles (0-2)", "odds": _prob_to_odds(1.0 - s_pred["p_over25"], 0.96, 1.30, 3.60)},
            ],
            "meta": {"category": "partidos", "match_id": str(star_match.get("id") or ""), "local_id": s_lid, "visitor_id": s_vid},
            "closes_at": closes_at,
            "status": "open",
        }
    )

    markets.append(
        {
            "id": f"j{target_week}_btts",
            "jornada": target_week,
            "market_type": "match_btts",
            "title": f"⚡ Ambos marcan · {s_lname} vs {s_vname}",
            "subtitle": "¿Marcarán gol tanto el equipo local como el visitante?",
            "options": [
                {"key": "yes", "label": "Sí marcan ambos", "odds": _prob_to_odds(s_pred["p_btts"], 0.96, 1.35, 3.50)},
                {"key": "no", "label": "No marcan ambos", "odds": _prob_to_odds(1.0 - s_pred["p_btts"], 0.96, 1.35, 3.50)},
            ],
            "meta": {"category": "partidos", "match_id": str(star_match.get("id") or ""), "local_id": s_lid, "visitor_id": s_vid},
            "closes_at": closes_at,
            "status": "open",
        }
    )

    # Goles totales de la jornada (los 10 partidos sumados)
    avg_wk_goals = (sum(weekly_goal_totals) / len(weekly_goal_totals)) if weekly_goal_totals else 25.5
    goal_line = round(avg_wk_goals - 0.5) + 0.5  # siempre acabado en .5 (ej. 24.5 o 25.5)
    p_over_wk = (
        (sum(1 for g in weekly_goal_totals if g > goal_line) + 1.0) / (len(weekly_goal_totals) + 2.0)
        if weekly_goal_totals
        else 0.50
    )
    markets.append(
        {
            "id": f"j{target_week}_goles_jornada",
            "jornada": target_week,
            "market_type": "week_total_goals",
            "title": f"⚽ Goles totales en la Jornada {target_week}",
            "subtitle": f"Suma de todos los goles marcados en los 10 partidos de la J{target_week}.",
            "options": [
                {"key": "over", "label": f"Más de {goal_line:.1f} goles", "odds": _prob_to_odds(p_over_wk, 0.96, 1.40, 3.20)},
                {"key": "under", "label": f"Menos de {goal_line:.1f} goles", "odds": _prob_to_odds(1.0 - p_over_wk, 0.96, 1.40, 3.20)},
            ],
            "meta": {"category": "partidos", "threshold": goal_line},
            "closes_at": closes_at,
            "status": "open",
        }
    )

    # Tarjeta roja en el partido estrella (~24% probabilidad histórica en LaLiga)
    p_red = 0.24
    markets.append(
        {
            "id": f"j{target_week}_roja_estrella",
            "jornada": target_week,
            "market_type": "match_red_card",
            "title": f"🟥 ¿Habrá tarjeta roja en {s_lname} vs {s_vname}?",
            "subtitle": "Cuenta roja directa o doble amarilla en el partido destacado.",
            "options": [
                {"key": "yes", "label": "Sí habrá roja", "odds": _prob_to_odds(p_red, 0.96, 2.80, 5.00)},
                {"key": "no", "label": "No habrá roja", "odds": _prob_to_odds(1.0 - p_red, 0.96, 1.18, 1.45)},
            ],
            "meta": {"category": "partidos", "local_id": s_lid, "visitor_id": s_vid, "local_name": s_lname, "visitor_name": s_vname},
            "closes_at": closes_at,
            "status": "open",
        }
    )

    # --- 4, 5, 6, 7) Mercados sobre JUGADORES REALES de vuestras plantillas ---
    active_teams = [t for t in datos.get("clasificacion", []) if is_active_for_betting(t)]
    all_master = extract_list(client.get_first_working([cmp("/players?x-lang=es")])[1])
    master_by_id = {str(p.get("id")): p for p in all_master if isinstance(p, dict) and p.get("id")}

    # Mapa de partido por club en target_week
    match_by_club: dict[int, dict[str, Any]] = {}
    for m in matches:
        lid, vid = to_int(m.get("localId"), 0), to_int(m.get("visitorId"), 0)
        if lid:
            match_by_club[lid] = {"is_home": True, "opp_id": vid, "match_id": str(m.get("id") or "")}
        if vid:
            match_by_club[vid] = {"is_home": False, "opp_id": lid, "match_id": str(m.get("id") or "")}

    owned_stars: list[dict[str, Any]] = []
    owned_gks: list[dict[str, Any]] = []
    for t in active_teams:
        for p in t.get("plantilla") or []:
            if str(p.get("estado") or "ok").lower() != "ok":
                continue
            pid = str(p.get("id") or "")
            mp = master_by_id.get(pid) or {}
            club_id = to_int(mp.get("teamId"), 0)
            if club_id not in match_by_club:
                continue
            item = {
                "id": pid,
                "nombre": p["nombre"],
                "posicion": p.get("posicion", "JUG"),
                "posicion_id": to_int(p.get("posicion_id"), 0),
                "valor": to_int(p.get("valor"), 0),
                "puntos": to_int(p.get("puntos"), 0),
                "media": float(p.get("media") or 0.0),
                "manager": t["manager"],
                "club_id": club_id,
                "club_name": _club_name(club_id),
                "opp_name": _club_name(match_by_club[club_id]["opp_id"]),
                "is_home": match_by_club[club_id]["is_home"],
            }
            if item["posicion_id"] == 1:
                owned_gks.append(item)
            else:
                owned_stars.append(item)

    owned_stars.sort(key=lambda x: (-x["valor"], -x["media"]))
    owned_gks.sort(key=lambda x: (-x["valor"], -x["media"]))

    # Consultar detalle histórico real de los top ~8 candidatos para tasas reales de gol y desviación
    candidates_for_detail = owned_stars[:8] + owned_gks[:2]
    details: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = {pool.submit(_fetch_player_detail, client, p["id"]): p["id"] for p in candidates_for_detail}
        for fut in as_completed(futs):
            details[futs[fut]] = fut.result()

    def _player_rates(pid: str, fallback_media: float) -> dict[str, float]:
        det = details.get(pid) or {}
        pstats = det.get("playerStats") or []
        pts_list: list[int] = []
        goal_games = 0
        played = 0
        for st in pstats:
            if not isinstance(st, dict):
                continue
            sd = st.get("stats") or {}
            mins = to_int((sd.get("mins_played") or [0])[0], 0)
            if mins <= 0:
                continue
            played += 1
            if to_int((sd.get("goals") or [0])[0], 0) >= 1:
                goal_games += 1
            tp = st.get("totalPoints")
            if tp is not None:
                pts_list.append(to_int(tp, 0))
        mean_pts = (sum(pts_list) / len(pts_list)) if pts_list else max(3.5, fallback_media)
        if len(pts_list) >= 3:
            var = sum((x - mean_pts) ** 2 for x in pts_list) / len(pts_list)
            std = max(2.2, min(6.5, math.sqrt(var)))
        else:
            std = 3.5
        p_goal = (goal_games + 0.6) / (played + 2.5) if played > 0 else 0.28
        return {"mean": mean_pts, "std": std, "p_goal": max(0.14, min(0.72, p_goal)), "played": float(played)}

    used_pids: set[str] = set()

    # 4) Duelo de Cracks (top 2 estrellas de distintos mánagers)
    if len(owned_stars) >= 2:
        star_a = owned_stars[0]
        star_b = next((s for s in owned_stars[1:] if s["manager"] != star_a["manager"]), owned_stars[1])
        used_pids.update([star_a["id"], star_b["id"]])
        ra = _player_rates(star_a["id"], star_a["media"])
        rb = _player_rates(star_b["id"], star_b["media"])
        rng_p = random.Random(target_week * 777 + 1)
        wa = wb = 0
        for _ in range(5000):
            sa = round(rng_p.gauss(ra["mean"], ra["std"]))
            sb = round(rng_p.gauss(rb["mean"], rb["std"]))
            if sa > sb:
                wa += 1
            elif sb > sa:
                wb += 1
        pa = wa / max(1, wa + wb)
        markets.append(
            {
                "id": f"j{target_week}_duelo_cracks",
                "jornada": target_week,
                "market_type": "player_duel",
                "title": f"🔥 Duelo de Cracks: {star_a['nombre']} vs {star_b['nombre']}",
                "subtitle": f"¿Quién hace más puntos Fantasy en la J{target_week}? ({star_a['club_name']} vs {star_a['opp_name']} · {star_b['club_name']} vs {star_b['opp_name']}). Empate = devolución.",
                "options": [
                    {"key": star_a["id"], "label": f"{star_a['nombre']} ({star_a['manager']})", "odds": _prob_to_odds(pa, 0.96, 1.30, 4.00)},
                    {"key": star_b["id"], "label": f"{star_b['nombre']} ({star_b['manager']})", "odds": _prob_to_odds(1.0 - pa, 0.96, 1.30, 4.00)},
                ],
                "meta": {
                    "category": "jugadores",
                    "player_a": star_a["id"],
                    "player_b": star_b["id"],
                },
                "closes_at": closes_at,
                "status": "open",
            }
        )

    # 5) 2x ¿Marca gol esta jornada? (top delanteros/ofensivos de vuestra liga)
    attackers = [s for s in owned_stars if s["posicion_id"] in (4, 3)]
    scorer_picks = attackers[:2]
    for idx, sp in enumerate(scorer_picks, start=1):
        rs = _player_rates(sp["id"], sp["media"])
        p_goal = rs["p_goal"]
        markets.append(
            {
                "id": f"j{target_week}_gol_{idx}",
                "jornada": target_week,
                "market_type": "player_goal",
                "title": f"⚽ ¿Marca gol {sp['nombre']} en la J{target_week}?",
                "subtitle": f"{sp['club_name']} {'en casa' if sp['is_home'] else 'fuera'} vs {sp['opp_name']} (de {sp['manager']}). Si no juega, devolución 100%.",
                "options": [
                    {"key": "yes", "label": f"Sí marca {sp['nombre']}", "odds": _prob_to_odds(p_goal, 0.96, 1.45, 5.50)},
                    {"key": "no", "label": "No marca", "odds": _prob_to_odds(1.0 - p_goal, 0.96, 1.18, 3.20)},
                ],
                "meta": {"category": "jugadores", "player_id": sp["id"], "player_name": sp["nombre"]},
                "closes_at": closes_at,
                "status": "open",
            }
        )

    # 6) Más / Menos puntos Fantasy de una estrella (preferimos una estrella distinta a las 2 de gol si existe)
    ou_star = next((s for s in owned_stars if s["id"] not in {x["id"] for x in scorer_picks}), owned_stars[0] if owned_stars else None)
    if ou_star:
        ro = _player_rates(ou_star["id"], ou_star["media"])
        line_pts = max(4.5, round(ro["mean"] - 0.5) + 0.5)
        # Probabilidad normal de superar line_pts
        z = (line_pts - ro["mean"]) / max(1.0, ro["std"])
        p_over_p = 0.5 * (1.0 - math.erf(z / math.sqrt(2.0)))
        markets.append(
            {
                "id": f"j{target_week}_pts_estrella",
                "jornada": target_week,
                "market_type": "player_points_over",
                "title": f"⭐ ¿Supera {ou_star['nombre']} los {line_pts:.1f} pts en la J{target_week}?",
                "subtitle": f"{ou_star['club_name']} vs {ou_star['opp_name']} (media {ou_star['media']:.1f} · equipo de {ou_star['manager']}). Si no juega, devolución.",
                "options": [
                    {"key": "over", "label": f"Más de {line_pts:.1f} pts", "odds": _prob_to_odds(p_over_p, 0.96, 1.35, 3.50)},
                    {"key": "under", "label": f"{line_pts:.1f} pts o menos", "odds": _prob_to_odds(1.0 - p_over_p, 0.96, 1.35, 3.50)},
                ],
                "meta": {"category": "jugadores", "player_id": ou_star["id"], "threshold": line_pts},
                "closes_at": closes_at,
                "status": "open",
            }
        )

    # 7) Portería a cero de un portero titular de vuestra liga
    if owned_gks:
        gk = owned_gks[0]
        gk_m = match_by_club[gk["club_id"]]
        if gk_m["is_home"]:
            gk_pred = _predict_match_poisson(gk["club_id"], gk_m["opp_id"], club_stats)
            p_cs = gk_pred["p_home_cs"]
        else:
            gk_pred = _predict_match_poisson(gk_m["opp_id"], gk["club_id"], club_stats)
            p_cs = gk_pred["p_away_cs"]
        p_cs = max(0.18, min(0.65, p_cs))
        markets.append(
            {
                "id": f"j{target_week}_porteria_cero",
                "jornada": target_week,
                "market_type": "gk_clean_sheet",
                "title": f"🧤 ¿Deja {gk['nombre']} su portería a cero en la J{target_week}?",
                "subtitle": f"{gk['club_name']} {'en casa' if gk['is_home'] else 'fuera'} vs {gk['opp_name']} (de {gk['manager']}). Si no juega, devolución.",
                "options": [
                    {"key": "yes", "label": "Sí (0 goles encajados)", "odds": _prob_to_odds(p_cs, 0.96, 1.50, 4.80)},
                    {"key": "no", "label": "No (encaja gol)", "odds": _prob_to_odds(1.0 - p_cs, 0.96, 1.20, 2.80)},
                ],
                "meta": {
                    "category": "jugadores",
                    "player_id": gk["id"],
                    "club_id": gk["club_id"],
                },
                "closes_at": closes_at,
                "status": "open",
            }
        )

    return markets


def _resolve_real_market(
    client: FantasyClient,
    mk: dict[str, Any],
    mk_week: int,
    cal_cache: dict[int, list[dict[str, Any]]],
    player_cache: dict[str, dict[str, Any]],
) -> tuple[bool, list[str], bool]:
    """
    Resuelve mercados de partidos reales y jugadores reales.
    Devuelve (puede_liquidarse, winning_keys, is_push).
    """
    mtype = mk.get("market_type")
    meta = mk.get("meta") or {}

    if mk_week not in cal_cache:
        raw = client.get_json(cmp(f"/calendar?weekNumber={mk_week}&x-lang=es"), allow_not_found=True)
        cal_cache[mk_week] = [m for m in extract_list(raw) if isinstance(m, dict)]
    wk_matches = cal_cache[mk_week]

    def _find_match(lid: int, vid: int) -> dict[str, Any] | None:
        for m in wk_matches:
            if to_int(m.get("localId"), 0) == lid and to_int(m.get("visitorId"), 0) == vid:
                return m
        return None

    def _get_player_week_stat(pid: str) -> dict[str, Any] | None:
        if pid not in player_cache:
            player_cache[pid] = _fetch_player_detail(client, pid)
        for st in player_cache[pid].get("playerStats") or []:
            if isinstance(st, dict) and to_int(st.get("weekNumber"), 0) == mk_week:
                return st
        return None

    if mtype in ("match_1x2", "match_over25", "match_btts"):
        m = _find_match(to_int(meta.get("local_id"), 0), to_int(meta.get("visitor_id"), 0))
        if not m or m.get("localScore") is None or m.get("visitorScore") is None:
            return False, [], False
        ls, vs = to_int(m["localScore"]), to_int(m["visitorScore"])
        if mtype == "match_1x2":
            return True, ["1" if ls > vs else ("2" if vs > ls else "X")], False
        if mtype == "match_over25":
            return True, ["over" if (ls + vs) >= 3 else "under"], False
        return True, ["yes" if (ls >= 1 and vs >= 1) else "no"], False

    if mtype == "week_total_goals":
        finished = [m for m in wk_matches if m.get("localScore") is not None and m.get("visitorScore") is not None]
        if len(finished) < len(wk_matches) or not finished:
            return False, [], False
        total_g = sum(to_int(m["localScore"]) + to_int(m["visitorScore"]) for m in finished)
        thr = float(meta.get("threshold") or 24.5)
        return True, ["over" if total_g > thr else "under"], False

    if mtype == "match_red_card":
        lid, vid = to_int(meta.get("local_id"), 0), to_int(meta.get("visitor_id"), 0)
        m = _find_match(lid, vid)
        if not m or m.get("localScore") is None or m.get("visitorScore") is None:
            return False, [], False
        all_p = extract_list(client.get_first_working([cmp("/players?x-lang=es")])[1])
        club_pids = [
            str(p["id"])
            for p in all_p
            if isinstance(p, dict)
            and to_int(p.get("teamId"), 0) in (lid, vid)
            and str(p.get("playerStatus") or "").strip().lower() != "out_of_league"
            and to_int(p.get("positionId"), 0) in (1, 2, 3, 4)
        ]
        red_found = False
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = {pool.submit(_fetch_player_detail, client, pid): pid for pid in club_pids if pid not in player_cache}
            for fut in as_completed(futs):
                player_cache[futs[fut]] = fut.result()
        for pid in club_pids:
            st = _get_player_week_stat(pid)
            if not st:
                continue
            sd = st.get("stats") or {}
            if to_int((sd.get("red_card") or [0])[0], 0) >= 1 or to_int((sd.get("second_yellow_card") or [0])[0], 0) >= 1:
                red_found = True
                break
        return True, ["yes" if red_found else "no"], False

    if mtype == "player_duel":
        pa_id = str(meta.get("player_a") or "")
        pb_id = str(meta.get("player_b") or "")
        sa = _get_player_week_stat(pa_id)
        sb = _get_player_week_stat(pb_id)
        if not sa or not sb:
            return False, [], False
        ma = to_int(((sa.get("stats") or {}).get("mins_played") or [0])[0], 0)
        mb = to_int(((sb.get("stats") or {}).get("mins_played") or [0])[0], 0)
        if ma == 0 or mb == 0:
            return True, [], True  # push si alguno no jugó
        pts_a = to_int(sa.get("totalPoints"), 0)
        pts_b = to_int(sb.get("totalPoints"), 0)
        if pts_a > pts_b:
            return True, [pa_id], False
        if pts_b > pts_a:
            return True, [pb_id], False
        return True, [], True

    if mtype in ("player_goal", "player_points_over", "gk_clean_sheet"):
        pid = str(meta.get("player_id") or "")
        st = _get_player_week_stat(pid)
        if not st:
            return False, [], False
        sd = st.get("stats") or {}
        mins = to_int((sd.get("mins_played") or [0])[0], 0)
        if mins == 0:
            return True, [], True  # devolución si no jugó
        if mtype == "player_goal":
            scored = to_int((sd.get("goals") or [0])[0], 0) >= 1
            return True, ["yes" if scored else "no"], False
        if mtype == "player_points_over":
            thr = float(meta.get("threshold") or 6.5)
            pts = to_int(st.get("totalPoints"), 0)
            return True, ["over" if pts > thr else "under"], False
        if mtype == "gk_clean_sheet":
            conceded = to_int((sd.get("goals_conceded") or [0])[0], 0)
            return True, ["yes" if conceded == 0 else "no"], False

    return False, [], False


def sync_supabase_betting(
    datos: dict[str, Any],
    sb_url: str,
    sb_service_key: str,
    fantasy_client: FantasyClient | None = None,
) -> None:
    """Sincroniza carteras, liquida jornadas terminadas y abre mercados de la próxima jornada."""
    sb = SupabaseAdminClient(sb_url, sb_service_key)
    print("🎰 Sincronizando Casa de Apuestas con Supabase...")

    active_teams = [t for t in datos.get("clasificacion", []) if is_active_for_betting(t)]
    ultima_jornada = int(datos.get("meta", {}).get("ultima_jornada") or 0)
    next_info = datos.get("meta", {}).get("proxima_jornada") or {}
    next_week = int(next_info.get("numero") or (ultima_jornada + 1))
    next_closes = str(next_info.get("apertura_iso") or "")
    if not next_closes:
        next_closes = datetime.now(timezone.utc).isoformat(timespec="seconds")

    # 1. Asegurar carteras y aplicar recarga semanal (+200) al entrar en una nueva jornada
    existing_wallets = {
        str(w["equipo_id"]): w for w in sb.select("betting_wallets", "select=*")
    }
    wallets_to_upsert: list[dict[str, Any]] = []
    stipend_count = 0
    for t in active_teams:
        tid = str(t["equipo_id"])
        existing = existing_wallets.get(tid)
        if not existing:
            wallets_to_upsert.append(
                {
                    "equipo_id": tid,
                    "manager_name": t["manager"],
                    "balance": INITIAL_BETTING_COINS,
                    "last_stipend_week": next_week,
                }
            )
        else:
            last_sw = int(existing.get("last_stipend_week") or 0)
            new_balance = int(existing.get("balance") or 0)
            updated = False
            if next_week > last_sw and last_sw > 0:
                new_balance += WEEKLY_STIPEND_COINS
                last_sw = next_week
                stipend_count += 1
                updated = True
            if existing.get("manager_name") != t["manager"] or updated:
                wallets_to_upsert.append(
                    {
                        "equipo_id": tid,
                        "manager_name": t["manager"],
                        "balance": new_balance,
                        "total_wagered": int(existing.get("total_wagered") or 0),
                        "total_won": int(existing.get("total_won") or 0),
                        "bets_won": int(existing.get("bets_won") or 0),
                        "bets_lost": int(existing.get("bets_lost") or 0),
                        "last_stipend_week": last_sw,
                    }
                )
    if wallets_to_upsert:
        sb.upsert("betting_wallets", wallets_to_upsert, on_conflict="equipo_id")
    if stipend_count:
        print(f"   ✓ Recarga de +{WEEKLY_STIPEND_COINS} monedas aplicada a {stipend_count} mánagers (J{next_week})")

    # 2. Liquidar mercados de jornadas ya finalizadas (jornada <= ultima_jornada)
    open_markets = sb.select("betting_markets", "status=neq.settled&select=*")
    settled_count = 0
    cal_cache: dict[int, list[dict[str, Any]]] = {}
    player_cache: dict[str, dict[str, Any]] = {}

    for mk in open_markets:
        mk_week = int(mk.get("jornada") or 0)
        if mk_week <= 0 or mk_week > ultima_jornada:
            continue

        week_key = str(mk_week)
        scores = {
            str(t["equipo_id"]): int(t.get("puntos_por_jornada", {}).get(week_key, 0))
            for t in active_teams
        }
        if not scores:
            continue

        mtype = mk.get("market_type")
        meta = mk.get("meta") or {}
        winning_keys: list[str] = []
        is_push = False

        if mtype == "mvp":
            hi = max(scores.values())
            winning_keys = [tid for tid, pts in scores.items() if pts == hi]
        elif mtype == "pagafantas":
            lo = min(scores.values())
            winning_keys = [tid for tid, pts in scores.items() if pts == lo]
        elif mtype == "duelo":
            ta = str(meta.get("team_a") or "")
            tb = str(meta.get("team_b") or "")
            pa = scores.get(ta, 0)
            pb = scores.get(tb, 0)
            if pa > pb:
                winning_keys = [ta]
            elif pb > pa:
                winning_keys = [tb]
            else:
                is_push = True
        elif mtype == "over_under":
            thr = int(meta.get("threshold") or 70)
            winning_keys = ["over"] if max(scores.values()) > thr else ["under"]
        else:
            if not fantasy_client:
                continue
            can_settle, winning_keys, is_push = _resolve_real_market(
                fantasy_client, mk, mk_week, cal_cache, player_cache
            )
            if not can_settle:
                continue

        # Procesar apuestas pendientes de este mercado
        pending_bets = sb.select(
            "bets",
            f"market_id=eq.{urllib.parse.quote(str(mk['id']))}&status=eq.pending&select=*",
        )
        if pending_bets:
            fresh_wallets = {
                str(w["equipo_id"]): w for w in sb.select("betting_wallets", "select=*")
            }
            for bet in pending_bets:
                tid = str(bet["equipo_id"])
                w = fresh_wallets.get(tid)
                stake = int(bet.get("stake") or 0)
                pot = int(bet.get("potential_payout") or 0)
                sel = str(bet.get("selection_key") or "")

                if is_push:
                    new_status = "refunded"
                    payout = stake
                    if w:
                        w["balance"] = int(w["balance"]) + stake
                        w["total_wagered"] = max(0, int(w["total_wagered"]) - stake)
                elif sel in winning_keys:
                    new_status = "won"
                    payout = pot
                    if w:
                        w["balance"] = int(w["balance"]) + pot
                        w["total_won"] = int(w["total_won"]) + pot
                        w["bets_won"] = int(w["bets_won"]) + 1
                else:
                    new_status = "lost"
                    payout = 0
                    if w:
                        w["bets_lost"] = int(w["bets_lost"]) + 1

                sb.patch(
                    "bets",
                    f"id=eq.{urllib.parse.quote(str(bet['id']))}",
                    {"status": new_status, "payout": payout},
                )

            sb.upsert("betting_wallets", list(fresh_wallets.values()), on_conflict="equipo_id")

        sb.patch(
            "betting_markets",
            f"id=eq.{urllib.parse.quote(str(mk['id']))}",
            {"status": "settled", "winning_keys": winning_keys},
        )
        settled_count += 1

    if settled_count:
        print(f"   ✓ {settled_count} mercado(s) de jornadas anteriores liquidados automáticamente")

    # 2b. Liquidar apuestas combinadas (combo_bets) de jornadas finalizadas
    try:
        pending_combos = sb.select("combo_bets", "status=eq.pending&select=*")
    except Exception:
        pending_combos = []

    if pending_combos:
        all_markets_map = {
            str(m["id"]): m for m in sb.select("betting_markets", "select=*")
        }
        fresh_wallets = {
            str(w["equipo_id"]): w for w in sb.select("betting_wallets", "select=*")
        }
        combos_settled = 0

        for combo in pending_combos:
            c_week = int(combo.get("jornada") or 0)
            if c_week <= 0 or c_week > ultima_jornada:
                continue

            legs = combo.get("legs") or []
            if not isinstance(legs, list) or not legs:
                continue

            # Comprobar que todos los mercados de la combinada ya estén liquidados
            if any((all_markets_map.get(str(lg.get("market_id"))) or {}).get("status") != "settled" for lg in legs):
                continue

            updated_legs: list[dict[str, Any]] = []
            any_lost = False
            won_count = 0
            eff_odds = 1.0

            for lg in legs:
                mk = all_markets_map.get(str(lg.get("market_id"))) or {}
                wkeys = mk.get("winning_keys") or []
                sel = str(lg.get("selection_key") or "")
                leg_odds = float(lg.get("odds") or 1.0)
                if mk.get("market_type") in ("duelo", "player_duel", "player_goal", "player_points_over", "gk_clean_sheet") and not wkeys:
                    leg_status = "refunded"
                elif sel in wkeys:
                    leg_status = "won"
                    won_count += 1
                    eff_odds *= leg_odds
                else:
                    leg_status = "lost"
                    any_lost = True
                lg_copy = dict(lg)
                lg_copy["status"] = leg_status
                updated_legs.append(lg_copy)

            tid = str(combo.get("equipo_id") or "")
            w = fresh_wallets.get(tid)
            stake = int(combo.get("stake") or 0)

            if any_lost:
                c_status = "lost"
                payout = 0
                if w:
                    w["bets_lost"] = int(w["bets_lost"]) + 1
            elif won_count == 0:
                c_status = "refunded"
                payout = stake
                if w:
                    w["balance"] = int(w["balance"]) + stake
                    w["total_wagered"] = max(0, int(w["total_wagered"]) - stake)
            else:
                c_status = "won"
                final_odds = round(eff_odds, 2)
                payout = int(round(stake * final_odds))
                if w:
                    w["balance"] = int(w["balance"]) + payout
                    w["total_won"] = int(w["total_won"]) + payout
                    w["bets_won"] = int(w["bets_won"]) + 1

            sb.patch(
                "combo_bets",
                f"id=eq.{urllib.parse.quote(str(combo['id']))}",
                {"status": c_status, "payout": payout, "legs": updated_legs},
            )
            combos_settled += 1

        if combos_settled:
            sb.upsert("betting_wallets", list(fresh_wallets.values()), on_conflict="equipo_id")
            print(f"   ✓ {combos_settled} apuesta(s) combinada(s) liquidadas automáticamente")

    # 3. Crear mercados para la próxima jornada (solo si aún no existen)
    if next_week > ultima_jornada and not next_info.get("en_vivo"):
        existing_next = {
            str(m["id"]): m
            for m in sb.select("betting_markets", f"jornada=eq.{next_week}&select=id,status,closes_at")
        }
        desired = build_markets_for_week(datos, next_week, next_closes)
        if fantasy_client:
            try:
                desired.extend(build_football_and_player_markets(fantasy_client, datos, next_week, next_closes))
            except Exception as fb_exc:
                print(f"   ⚠️  Aviso generando mercados de partidos/jugadores reales: {fb_exc}")
        to_create = [m for m in desired if m["id"] not in existing_next]
        if to_create:
            sb.upsert("betting_markets", to_create, on_conflict="id")
            print(f"   ✓ Creados {len(to_create)} mercados con cuotas automáticas para la Jornada {next_week}")
        else:
            print(f"   ✓ Mercados de la Jornada {next_week} ya estaban abiertos ({len(existing_next)})")


def generate_manager_pins(
    datos: dict[str, Any],
    sb_url: str,
    sb_service_key: str,
    force_regenerate: bool = False,
) -> int:
    """Genera PINs aleatorios de 4 dígitos, sube solo su hash SHA-256 a Supabase y los imprime en local."""
    sb = SupabaseAdminClient(sb_url, sb_service_key)
    active_teams = [t for t in datos.get("clasificacion", []) if is_active_for_betting(t)]
    if not active_teams:
        print("❌ No hay mánagers activos en datos.json.")
        return 1

    # Asegurar carteras antes de insertar PINs (foreign key)
    sync_supabase_betting(datos, sb_url, sb_service_key)

    existing_pins = {
        str(p["equipo_id"]) for p in sb.select("manager_pins", "select=equipo_id")
    }
    rows: list[dict[str, str]] = []
    generated: list[tuple[str, str]] = []

    for t in active_teams:
        tid = str(t["equipo_id"])
        if tid in existing_pins and not force_regenerate:
            continue
        pin = f"{secrets.randbelow(9000) + 1000}"
        pin_hash = hashlib.sha256(f"{tid}:{pin}".encode("utf-8")).hexdigest()
        rows.append({"equipo_id": tid, "pin_hash": pin_hash})
        generated.append((t["manager"], pin))

    if not rows:
        print("ℹ️  Todos los mánagers activos ya tienen un PIN asignado en Supabase.")
        print("   Si quieres generar PINs nuevos para todos, ejecuta:")
        print("   python fetch_league.py --generar-pines --forzar-pines")
        return 0

    sb.upsert("manager_pins", rows, on_conflict="equipo_id")
    print("\n🔐 PINs secretos generados y guardados (cifrados) en Supabase:")
    print("   Pásale a cada amigo el suyo por privado (NUNCA se guardan en texto plano ni en GitHub):\n")
    for manager, pin in generated:
        print(f"   • {manager:<14} →  PIN: {pin}")
    print("")
    return 0


def detect_league_name_and_week(
    client: FantasyClient, league_id: str
) -> tuple[str, int, dict[str, Any] | None]:
    """Obtiene el nombre de la liga, la jornada jugada y los datos de la próxima jornada."""
    league_name = f"Liga {league_id}"
    current_week = 0
    next_week_info: dict[str, Any] | None = None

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

        if week_num > 0 or week_payload.get("openingWeekDate"):
            next_week_info = {
                "numero": week_num,
                "en_vivo": is_live,
                "apertura_iso": str(week_payload.get("openingWeekDate") or ""),
                "cierre_iso": str(week_payload.get("closingWeekDate") or ""),
            }

    return league_name, current_week, next_week_info


def extract_player_image(pm: dict[str, Any]) -> str:
    images = pm.get("images")
    if isinstance(images, dict):
        transparent = images.get("transparent")
        if isinstance(transparent, dict) and transparent.get("256x256"):
            return str(transparent["256x256"])
        if isinstance(images.get("beat"), dict) and images["beat"].get("256x256"):
            return str(images["beat"]["256x256"])
    if pm.get("image"):
        return str(pm["image"])
    return ""


def fetch_squads_by_team(
    client: FantasyClient, league_id: str
) -> dict[str, list[dict[str, Any]]]:
    """Descarga la plantilla actual de cada equipo (jugadores, puntos, valor y cláusula)."""
    print("👕 Descargando plantillas actuales de los equipos...")
    _, payload = client.get_first_working(
        [
            cmp(f"/leagues/{league_id}/teams?x-lang=es"),
            f"/api/v4/leagues/{league_id}/teams?x-lang=es",
        ]
    )
    teams = extract_list(payload)
    squads: dict[str, list[dict[str, Any]]] = {}

    for t in teams:
        if not isinstance(t, dict):
            continue
        team_id = str(t.get("id") or "")
        if not team_id:
            continue
        raw_players = t.get("players") or []
        parsed_players: list[dict[str, Any]] = []
        for p in raw_players:
            if not isinstance(p, dict):
                continue
            pm = p.get("playerMaster") if isinstance(p.get("playerMaster"), dict) else p
            pos_id = to_int(pm.get("positionId"), 0)
            parsed_players.append(
                {
                    "id": str(pm.get("id") or ""),
                    "nombre": str(pm.get("nickname") or pm.get("name") or "Jugador").strip(),
                    "nombre_completo": str(pm.get("name") or pm.get("nickname") or "Jugador").strip(),
                    "posicion_id": pos_id,
                    "posicion": POSITION_LABELS.get(pos_id, "JUG"),
                    "puntos": to_int(pm.get("points"), 0),
                    "media": round(to_number(pm.get("averagePoints"), 0.0), 1),
                    "valor": to_int(pm.get("marketValue"), 0),
                    "clausula": to_int(p.get("buyoutClause"), 0),
                    "estado": str(pm.get("playerStatus") or "ok"),
                    "imagen": extract_player_image(pm),
                }
            )
        parsed_players.sort(key=lambda x: (x["posicion_id"] or 99, -x["valor"], -x["puntos"]))
        squads[team_id] = parsed_players

    print(f"   ✓ Plantillas descargadas ({len(squads)} equipos)")
    return squads


def fetch_market_activity(
    client: FantasyClient,
    league_id: str,
    standings: list[dict[str, Any]],
    max_pages: int = 25,
) -> dict[str, Any]:
    """Descarga el historial de fichajes, ventas y clausulazos de la liga."""
    print("🔄 Descargando muro de fichajes y clausulazos...")
    user_map: dict[str, dict[str, str]] = {}
    summary: dict[str, dict[str, Any]] = {}
    for team in standings:
        uid = str(team["usuario_id"])
        tid = str(team["equipo_id"])
        user_map[uid] = {"manager": team["manager"], "equipo_id": tid}
        summary[tid] = {
            "equipo_id": tid,
            "manager": team["manager"],
            "clausulazos_hechos": 0,
            "clausulazos_sufridos": 0,
            "gastado_clausulas": 0,
            "ingresado_clausulas": 0,
            "fichajes_mercado": 0,
            "ventas_mercado": 0,
            "blindajes": 0,
        }

    # Mapa maestro de jugadores para resolver nombres e imágenes de movimientos pasados
    _, players_payload = client.get_first_working([cmp("/players?x-lang=es")])
    player_map: dict[str, dict[str, str]] = {}
    for p in extract_list(players_payload):
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "")
        if not pid:
            continue
        player_map[pid] = {
            "nombre": str(p.get("nickname") or p.get("name") or f"Jugador #{pid}").strip(),
            "posicion": POSITION_LABELS.get(to_int(p.get("positionId"), 0), "JUG"),
            "imagen": extract_player_image(p),
        }

    all_events: list[dict[str, Any]] = []
    for page in range(max_pages):
        raw_page = client.get_json(
            cmp(f"/leagues/{league_id}/activity/{page}?x-lang=es"),
            allow_not_found=True,
        )
        items = extract_list(raw_page)
        if not items:
            break
        all_events.extend(it for it in items if isinstance(it, dict))
        time.sleep(0.08)

    movements: list[dict[str, Any]] = []
    record_buyout: dict[str, Any] | None = None
    total_clausulazos = 0
    total_fichajes = 0
    total_ventas = 0

    for ev in all_events:
        at = to_int(ev.get("activityTypeId"), -1)
        if at not in (1, 31, 33, 4):
            continue

        u1_id = str(ev.get("user1Id") or "")
        u2_id = str(ev.get("user2Id") or "")
        u1 = user_map.get(u1_id, {"manager": f"Mánager {u1_id}" if u1_id else "", "equipo_id": ""})
        u2 = user_map.get(u2_id, {"manager": f"Mánager {u2_id}" if u2_id else "", "equipo_id": ""})
        pid = str(ev.get("playerMasterId") or "")
        pinfo = player_map.get(pid, {"nombre": f"Jugador #{pid}", "posicion": "JUG", "imagen": ""})
        amount = to_int(ev.get("amount"), 0)
        fecha = str(ev.get("createdAt") or "")

        if at == 1:
            tipo = "clausulazo"
            total_clausulazos += 1
            if u1["equipo_id"] in summary:
                summary[u1["equipo_id"]]["clausulazos_hechos"] += 1
                summary[u1["equipo_id"]]["gastado_clausulas"] += amount
            if u2["equipo_id"] in summary:
                summary[u2["equipo_id"]]["clausulazos_sufridos"] += 1
                summary[u2["equipo_id"]]["ingresado_clausulas"] += amount
            if record_buyout is None or amount > record_buyout["importe"]:
                record_buyout = {
                    "jugador": pinfo["nombre"],
                    "posicion": pinfo["posicion"],
                    "jugador_imagen": pinfo["imagen"],
                    "comprador": u1["manager"],
                    "vendedor": u2["manager"],
                    "importe": amount,
                    "fecha": fecha,
                }
        elif at == 31:
            tipo = "fichaje"
            total_fichajes += 1
            if u1["equipo_id"] in summary:
                summary[u1["equipo_id"]]["fichajes_mercado"] += 1
        elif at == 33:
            tipo = "venta"
            total_ventas += 1
            if u1["equipo_id"] in summary:
                summary[u1["equipo_id"]]["ventas_mercado"] += 1
        else:
            tipo = "blindaje"
            if u1["equipo_id"] in summary:
                summary[u1["equipo_id"]]["blindajes"] += 1

        movements.append(
            {
                "tipo": tipo,
                "fecha": fecha,
                "comprador": u1["manager"],
                "comprador_id": u1["equipo_id"],
                "vendedor": u2["manager"] if at == 1 else "Mercado",
                "vendedor_id": u2["equipo_id"] if at == 1 else "",
                "jugador": pinfo["nombre"],
                "posicion": pinfo["posicion"],
                "jugador_imagen": pinfo["imagen"],
                "importe": amount,
            }
        )

    movements.sort(key=lambda m: m["fecha"], reverse=True)
    resumen_lista = sorted(
        summary.values(),
        key=lambda x: (-x["clausulazos_hechos"], -x["gastado_clausulas"]),
    )

    print(
        f"   ✓ Actividad procesada ({total_clausulazos} clausulazos, "
        f"{total_fichajes} fichajes, {total_ventas} ventas)"
    )
    return {
        "total_clausulazos": total_clausulazos,
        "total_fichajes": total_fichajes,
        "total_ventas": total_ventas,
        "clausulazo_record": record_buyout,
        "resumen_managers": resumen_lista,
        "ultimos_movimientos": movements[:80],
    }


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


def lookup_historical_value(
    history: list[tuple[str, int]], target_date: str, fallback: int
) -> int:
    """Devuelve el marketValue de un jugador en target_date (YYYY-MM-DD) o el día previo más cercano."""
    if not history:
        return fallback
    if not target_date:
        return history[-1][1]
    best_val: int | None = None
    for date_str, val in history:
        if date_str <= target_date:
            best_val = val
        else:
            break
    if best_val is not None:
        return best_val
    # Si la fecha de la jornada es anterior al primer registro, usar el primer valor conocido
    return history[0][1]


IMG_PLAYERS_PREFIX = "https://assets-fantasy.llt-services.com/players/"

ESTADO_TO_CODE = {
    "ok": 0,
    "doubtful": 1,
    "injured": 2,
    "suspended": 3,
}


def _today_madrid_iso() -> str:
    """Devuelve la fecha actual YYYY-MM-DD en hora de España (con fallback UTC+1)."""
    try:
        from zoneinfo import ZoneInfo

        return datetime.now(ZoneInfo("Europe/Madrid")).date().isoformat()
    except Exception:
        return datetime.now(timezone(timedelta(hours=1))).date().isoformat()


def load_market_history_json(
    input_path: Path,
) -> tuple[dict[str, list[tuple[str, int]]], str]:
    """
    Carga el historial diario previamente guardado en historial_mercado.json.
    Devuelve (histories_by_pid, ultima_fecha_iso). Si no existe o es inválido, devuelve ({}, "").
    """
    if not input_path.is_file():
        return {}, ""
    try:
        payload = json.loads(input_path.read_text(encoding="utf-8"))
        fechas = payload.get("fechas") or []
        jugadores = payload.get("jugadores") or {}
        if not isinstance(fechas, list) or not isinstance(jugadores, dict) or not fechas:
            return {}, ""
        histories: dict[str, list[tuple[str, int]]] = {}
        n_fechas = len(fechas)
        for pid, pairs in jugadores.items():
            if not isinstance(pairs, list):
                continue
            rows: list[tuple[str, int]] = []
            for pair in pairs:
                if isinstance(pair, list) and len(pair) >= 2:
                    idx = to_int(pair[0], -1)
                    mv = to_int(pair[1], 0)
                    if 0 <= idx < n_fechas and mv > 0:
                        rows.append((str(fechas[idx]), mv))
            if rows:
                histories[str(pid)] = rows
        last_date = str(fechas[-1]) if fechas else ""
        return histories, last_date
    except Exception as exc:
        print(f"⚠️  No se pudo leer caché '{input_path.name}' ({exc}); se descargará de nuevo.")
        return {}, ""


def _fetch_single_player_mv(
    client: FantasyClient, pid: str
) -> tuple[str, list[tuple[str, int]]]:
    """Descarga el historial diario de valor de mercado de un jugador."""
    raw = client.get_json(
        cmp(f"/player/{pid}/market-value?x-lang=es"),
        allow_not_found=True,
    )
    rows: list[tuple[str, int]] = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            dstr = str(entry.get("date") or "")[:10]
            mv = to_int(entry.get("marketValue"), 0)
            if dstr and mv > 0:
                rows.append((dstr, mv))
        rows.sort(key=lambda x: x[0])
    return pid, rows


def fetch_all_players_market_radar(
    client: FantasyClient,
    squads_by_team: dict[str, list[dict[str, Any]]],
    standings: list[dict[str, Any]],
    fresh_histories: dict[str, list[tuple[str, int]]] | None = None,
    cached_histories: dict[str, list[tuple[str, int]]] | None = None,
    cached_last_date: str = "",
    force_refresh_market: bool = False,
    preserve_history_pids: set[str] | None = None,
) -> tuple[list[list[Any]], dict[str, list[tuple[str, int]]], bool]:
    """
    Descarga los jugadores activos de LaLiga Fantasy y su variación diaria (24h) y semanal (7d)
    de valor de mercado. Excluye jugadores fuera de liga (playerStatus='out_of_league') y
    entrenadores (positionId=5) salvo que algún mánager tenga uno en plantilla.

    Optimización horaria:
      - El historial completo de valores (~578 jugadores activos) solo se descarga 1 vez al día,
        justo cuando LaLiga publica los valores de una nueva fecha (detectado mediante una
        sonda de 3 jugadores top al cambiar de día), o si se pasa --forzar-mercado.
      - En las demás ejecuciones horarias del mismo día reutiliza historial_mercado.json,
        actualizando igualmente propietarios, puntos, media y estado físico de /players.

    Formato compacto por jugador:
      [id, nombre, pos_id, club_id, valor, delta_24h, delta_7d, puntos, media, estado_code, owner, img_rel]
    """
    print("📊 Actualizando radar de mercado (jugadores activos de LaLiga)...")
    _, raw_players = client.get_first_working([cmp("/players?x-lang=es")])
    raw_list = [p for p in extract_list(raw_players) if isinstance(p, dict) and p.get("id")]
    if not raw_list:
        fallback = dict(cached_histories or {})
        fallback.update(fresh_histories or {})
        return [], fallback, False

    # Mapa jugador_id -> nombre del mánager propietario en vuestra liga
    team_name_by_id = {str(t["equipo_id"]): t["manager"] for t in standings}
    owner_by_pid: dict[str, str] = {}
    for tid, plist in squads_by_team.items():
        mname = team_name_by_id.get(str(tid), "")
        for p in plist:
            pid = str(p.get("id") or "")
            if pid and mname:
                owner_by_pid[pid] = mname

    # Filtrar jugadores fuera de LaLiga ('out_of_league') y entrenadores (positionId=5) no usados
    all_players: list[dict[str, Any]] = []
    skipped_out_of_league = 0
    skipped_coaches = 0
    for p in raw_list:
        pid = str(p["id"])
        status_str = str(p.get("playerStatus") or "ok").strip().lower()
        pos_id = to_int(p.get("positionId"), 0)
        if status_str == "out_of_league":
            skipped_out_of_league += 1
            continue
        if pos_id not in (1, 2, 3, 4) and pid not in owner_by_pid:
            skipped_coaches += 1
            continue
        all_players.append(p)

    if skipped_out_of_league or skipped_coaches:
        print(
            f"   🧹 Filtrados {skipped_out_of_league} jugadores fuera de LaLiga y "
            f"{skipped_coaches} entrenadores ({len(all_players)} jugadores activos)"
        )

    all_pids_set = {str(p["id"]) for p in all_players}
    keep_pids = all_pids_set | set(preserve_history_pids or set())

    cached_map = dict(cached_histories or {})
    fresh_map = dict(fresh_histories or {})
    today_str = _today_madrid_iso()

    need_full_refresh = False
    refresh_reason = ""
    probed_histories: dict[str, list[tuple[str, int]]] = {}

    if force_refresh_market:
        need_full_refresh = True
        refresh_reason = "forzado con --forzar-mercado"
    elif not cached_map or len(cached_map) < 100 or not cached_last_date:
        need_full_refresh = True
        refresh_reason = "sin caché previa válida en historial_mercado.json"
    elif cached_last_date >= today_str:
        need_full_refresh = False
        print(
            f"   ⚡ Historial de mercado ya actualizado hoy ({cached_last_date}); "
            f"reutilizando caché ({len(all_pids_set & set(cached_map.keys()))} jugadores activos, 0 peticiones extra)."
        )
    else:
        # Cambió el día: sondeamos 3 jugadores activos de alto valor para ver si LaLiga
        # ya ha publicado los nuevos valores del día antes de lanzar las ~578 peticiones.
        candidates = sorted(
            [
                p
                for p in all_players
                if str(p["id"]) in cached_map
                and cached_map[str(p["id"])]
                and cached_map[str(p["id"])][-1][0] == cached_last_date
            ],
            key=lambda p: to_int(p.get("marketValue"), 0),
            reverse=True,
        )[:3]
        if not candidates:
            need_full_refresh = True
            refresh_reason = "sin jugadores sonda activos en caché"
        else:
            newest_probed_date = cached_last_date
            for cand in candidates:
                pid_c = str(cand["id"])
                _, rows_c = _fetch_single_player_mv(client, pid_c)
                if rows_c:
                    probed_histories[pid_c] = rows_c
                    if rows_c[-1][0] > newest_probed_date:
                        newest_probed_date = rows_c[-1][0]
            if newest_probed_date > cached_last_date:
                need_full_refresh = True
                refresh_reason = f"LaLiga publicó nuevos valores ({cached_last_date} -> {newest_probed_date})"
            else:
                need_full_refresh = False
                print(
                    f"   ⚡ LaLiga aún mantiene los valores del {cached_last_date} "
                    f"(sonda de {len(candidates)} jugadores); reutilizando caché hasta la actualización diaria."
                )

    if need_full_refresh:
        print(f"   🔄 Descargando historial diario completo ({refresh_reason})...")
        histories: dict[str, list[tuple[str, int]]] = {
            pid: rows for pid, rows in cached_map.items() if pid in keep_pids and pid not in all_pids_set
        }
        histories.update({pid: rows for pid, rows in fresh_map.items() if pid in keep_pids})
        histories.update(probed_histories)
        missing_pids = [str(p["id"]) for p in all_players if str(p["id"]) not in histories]
        if missing_pids:
            with ThreadPoolExecutor(max_workers=16) as pool:
                futs = [pool.submit(_fetch_single_player_mv, client, pid) for pid in missing_pids]
                for fut in as_completed(futs):
                    pid, rows = fut.result()
                    histories[pid] = rows
        market_refreshed = True
    else:
        pruned_count = sum(1 for pid in cached_map if pid not in keep_pids)
        histories = {pid: rows for pid, rows in cached_map.items() if pid in keep_pids}
        histories.update({pid: rows for pid, rows in fresh_map.items() if pid in keep_pids})
        histories.update(probed_histories)
        # Si faltan jugadores activos nuevos que no estaban en la caché, descargar solo esos pocos
        new_active_missing = [pid for pid in all_pids_set if pid not in histories]
        if new_active_missing:
            with ThreadPoolExecutor(max_workers=10) as pool:
                futs = [pool.submit(_fetch_single_player_mv, client, pid) for pid in new_active_missing]
                for fut in as_completed(futs):
                    pid, rows = fut.result()
                    if rows:
                        histories[pid] = rows
        market_refreshed = pruned_count > 0 or bool(new_active_missing)

    max_hist_date = max(
        (rows[-1][0] for pid, rows in histories.items() if pid in all_pids_set and rows),
        default="",
    )

    compact_rows: list[list[Any]] = []
    for p in all_players:
        pid = str(p["id"])
        nombre = str(p.get("nickname") or p.get("name") or f"Jugador #{pid}").strip()
        pos_id = to_int(p.get("positionId"), 0)
        club_id = to_int(p.get("teamId"), 0)
        valor = to_int(p.get("marketValue"), 0)
        puntos = to_int(p.get("points"), 0)
        media = round(to_number(p.get("averagePoints"), 0.0), 1)
        estado_str = str(p.get("playerStatus") or "ok").lower()
        estado_code = ESTADO_TO_CODE.get(estado_str, 0)
        owner = owner_by_pid.get(pid, "")
        img_full = extract_player_image(p)
        img_rel = img_full[len(IMG_PLAYERS_PREFIX):] if img_full.startswith(IMG_PLAYERS_PREFIX) else img_full

        hist = histories.get(pid) or []
        delta_24h = 0
        delta_7d = 0
        if len(hist) >= 2 and (not max_hist_date or hist[-1][0] == max_hist_date):
            latest_val = hist[-1][1]
            delta_24h = latest_val - hist[-2][1]
            idx_7 = max(0, len(hist) - 8)
            delta_7d = latest_val - hist[idx_7][1]
            if valor <= 0:
                valor = latest_val

        compact_rows.append(
            [pid, nombre, pos_id, club_id, valor, delta_24h, delta_7d, puntos, media, estado_code, owner, img_rel]
        )

    compact_rows.sort(key=lambda r: (-r[5], -r[4]))
    modo_txt = "actualización diaria completa" if need_full_refresh else "caché diaria reutilizada"
    print(f"   ✓ Radar generado ({len(compact_rows)} jugadores activos, {modo_txt})")
    return compact_rows, histories, market_refreshed


def save_market_history_json(
    histories: dict[str, list[tuple[str, int]]],
    output_path: Path,
) -> None:
    """
    Guarda el historial diario compacto de todos los jugadores en historial_mercado.json
    (cargado bajo demanda en la web al pulsar en la variación diaria de un jugador).
    Formato:
      {
        "fechas": ["2026-07-29", ...],
        "jugadores": { "<pid>": [[date_idx, marketValue], ...] }
      }
    """
    all_dates = sorted({d for rows in histories.values() for d, _ in rows})
    date_to_idx = {d: i for i, d in enumerate(all_dates)}
    compact_players: dict[str, list[list[int]]] = {}
    for pid, rows in histories.items():
        if not rows:
            continue
        compact_players[str(pid)] = [[date_to_idx[d], mv] for d, mv in rows]

    payload = {
        "fechas": all_dates,
        "jugadores": compact_players,
    }
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    kb = output_path.stat().st_size / 1024
    print(f"   ✓ Historial diario guardado en '{output_path.name}' ({len(compact_players)} jugadores, {kb:.1f} KB)")


def fetch_next_fixtures_and_club_badges(
    client: FantasyClient,
    next_week: int,
) -> tuple[dict[str, str], dict[str, Any], dict[str, str]]:
    """
    Descarga los escudos oficiales de clubes (/api/v3/teams-master) y los emparejamientos
    de la próxima jornada (/calendar?weekNumber=N) para mostrar el próximo rival (casa/fuera).
    Devuelve (clubes_escudos, proximos_partidos, clubes_nombres).
    """
    clubes_nombres: dict[str, str] = {str(k): v for k, v in CLUB_NAMES.items()}
    clubes_escudos: dict[str, str] = {}

    raw_teams = client.get_json("/api/v3/teams-master?x-lang=es", allow_not_found=True)
    for item in extract_list(raw_teams):
        if not isinstance(item, dict):
            continue
        cid = str(item.get("id") or "").strip()
        if not cid:
            continue
        badge = str(item.get("badgeColor") or item.get("badgeWhite") or "").strip()
        if badge:
            clubes_escudos[cid] = badge
        if cid not in clubes_nombres:
            raw_name = str(item.get("name") or item.get("shortName") or "").strip()
            if raw_name:
                clubes_nombres[cid] = raw_name

    por_club: dict[str, list[int]] = {}
    if next_week > 0:
        raw_cal = client.get_json(
            cmp(f"/calendar?weekNumber={next_week}&x-lang=es"),
            allow_not_found=True,
        )
        for m in extract_list(raw_cal):
            if not isinstance(m, dict):
                continue
            lid = to_int(m.get("localId"), 0)
            vid = to_int(m.get("visitorId"), 0)
            if lid and vid:
                # [rival_club_id, es_en_casa (1=casa, 0=fuera), numero_jornada]
                por_club[str(lid)] = [vid, 1, next_week]
                por_club[str(vid)] = [lid, 0, next_week]

    print(
        f"   ✓ Próximos partidos J{next_week} y escudos cargados "
        f"({len(por_club) // 2} partidos, {len(clubes_escudos)} escudos)"
    )
    return (
        clubes_escudos,
        {"jornada": next_week, "por_club": por_club},
        clubes_nombres,
    )


def fetch_weekly_xi_values(
    client: FantasyClient,
    standings: list[dict[str, Any]],
    jornadas: list[int],
    cached_histories: dict[str, list[tuple[str, int]]] | None = None,
) -> tuple[
    dict[str, dict[int, int]],
    dict[str, dict[int, int]],
    dict[str, dict[int, list[list[Any]]]],
    dict[str, list[Any]],
    dict[str, list[tuple[str, int]]],
]:
    """
    Para cada equipo y jornada jugada, descarga el 11 titular alineado y calcula
    su valor histórico real en la fecha exacta de esa jornada.
    Reutiliza cached_histories (de historial_mercado.json) cuando ya cubre las fechas necesarias.
    Devuelve (valor_xi_por_equipo, num_titulares_por_equipo, alineaciones_por_equipo, jugadores_meta, fresh_histories).
    """
    if not jornadas or not standings:
        return {}, {}, {}, {}, {}

    print("📐 Calculando valor histórico y alineaciones del 11 titular en cada jornada...")

    # 1. Descargar alineaciones por (equipo_id, jornada) en paralelo
    tasks = [(team["equipo_id"], wk) for team in standings for wk in jornadas]
    lineup_records: dict[tuple[str, int], dict[str, Any]] = {}
    unique_player_ids: set[str] = set()
    needed_date_by_pid: dict[str, str] = {}
    jugadores_meta: dict[str, list[Any]] = {}

    def _fetch_one_lineup(team_id: str, wk: int) -> tuple[str, int, Any]:
        data = client.get_json(
            cmp(f"/teams/{team_id}/lineup/week/{wk}?x-lang=es"),
            allow_not_found=True,
        )
        return team_id, wk, data

    line_pos_fallback = {"goalkeeper": 1, "defender": 2, "midfield": 3, "striker": 4}

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_fetch_one_lineup, tid, wk) for tid, wk in tasks]
        for fut in as_completed(futures):
            tid, wk, data = fut.result()
            if not isinstance(data, dict):
                continue
            snap = str(data.get("teamSnapshotTookOn") or "")
            snap_date = snap[:10] if len(snap) >= 10 else ""
            formation = data.get("formation") or {}
            starters: list[tuple[str, int, int]] = []
            for line_key in ("goalkeeper", "defender", "midfield", "striker"):
                for p in formation.get(line_key) or []:
                    if not isinstance(p, dict):
                        continue
                    pm = p.get("playerMaster") if isinstance(p.get("playerMaster"), dict) else p
                    pid = str(pm.get("id") or "")
                    fallback_mv = to_int(pm.get("marketValue"), 0)
                    wk_pts = to_int(
                        p.get("weekPoints")
                        if p.get("weekPoints") is not None
                        else pm.get("weekPoints"),
                        0,
                    )
                    if pid:
                        unique_player_ids.add(pid)
                        if snap_date and snap_date > needed_date_by_pid.get(pid, ""):
                            needed_date_by_pid[pid] = snap_date
                        if pid not in jugadores_meta:
                            pos_id = to_int(pm.get("positionId"), line_pos_fallback[line_key]) or line_pos_fallback[line_key]
                            nombre = str(pm.get("nickname") or pm.get("name") or f"Jugador #{pid}").strip()
                            img = extract_player_image(pm)
                            jugadores_meta[pid] = [nombre, pos_id, img]
                    starters.append((pid, fallback_mv, wk_pts))
            lineup_records[(tid, wk)] = {
                "date": snap_date,
                "starters": starters,
                "fallback_team_value": to_int(data.get("teamValue"), 0),
            }

    # 2. Reutilizar historial diario en caché y descargar solo los que falten o estén desactualizados
    cached_map = cached_histories or {}
    player_histories: dict[str, list[tuple[str, int]]] = {}
    fresh_histories: dict[str, list[tuple[str, int]]] = {}
    pids_to_fetch: list[str] = []

    for pid in unique_player_ids:
        cached_rows = cached_map.get(pid)
        need_date = needed_date_by_pid.get(pid, "")
        if cached_rows and (not need_date or cached_rows[-1][0] >= need_date):
            player_histories[pid] = cached_rows
        else:
            pids_to_fetch.append(pid)

    if pids_to_fetch:
        with ThreadPoolExecutor(max_workers=10) as pool:
            futures = [pool.submit(_fetch_single_player_mv, client, pid) for pid in pids_to_fetch]
            for fut in as_completed(futures):
                pid, rows = fut.result()
                player_histories[pid] = rows
                fresh_histories[pid] = rows

    # 3. Sumar el valor histórico del 11 titular y guardar alineación compacta [pid, pts]
    xi_values: dict[str, dict[int, int]] = {t["equipo_id"]: {} for t in standings}
    xi_counts: dict[str, dict[int, int]] = {t["equipo_id"]: {} for t in standings}
    xi_lineups: dict[str, dict[int, list[list[Any]]]] = {t["equipo_id"]: {} for t in standings}

    for (tid, wk), rec in lineup_records.items():
        starters = rec["starters"]
        snap_date = rec["date"]
        total_xi_val = 0
        compact_xi: list[list[Any]] = []
        for pid, fallback_mv, wk_pts in starters:
            hist = player_histories.get(pid, [])
            total_xi_val += lookup_historical_value(hist, snap_date, fallback_mv)
            if pid:
                compact_xi.append([pid, wk_pts])
        xi_values.setdefault(tid, {})[wk] = total_xi_val
        xi_counts.setdefault(tid, {})[wk] = len(starters)
        xi_lineups.setdefault(tid, {})[wk] = compact_xi

    reused_count = len(unique_player_ids) - len(pids_to_fetch)
    print(
        f"   ✓ 11 titulares procesados ({len(lineup_records)} alineaciones, "
        f"{len(pids_to_fetch)} historiales descargados, {reused_count} reutilizados de caché)"
    )
    return xi_values, xi_counts, xi_lineups, jugadores_meta, fresh_histories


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


def build_datos_json(
    client: FantasyClient,
    league_id: str,
    force_refresh_market: bool = False,
) -> dict[str, Any]:
    """Construye la estructura limpia y completa que consumirá la web."""
    print(f"🏟️  Conectando con la liga {league_id}...")
    league_name, current_week, next_week_info = detect_league_name_and_week(client, league_id)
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

    squads_by_team = fetch_squads_by_team(client, league_id)
    mercado = fetch_market_activity(client, league_id, standings)

    cached_histories, cached_last_date = load_market_history_json(HISTORY_OUTPUT_PATH)

    weekly = fetch_weekly_rankings(client, league_id, current_week)
    jornadas = sorted(weekly.keys())
    xi_values_by_team, xi_counts_by_team, xi_lineups_by_team, jugadores_meta, fresh_xi_histories = fetch_weekly_xi_values(
        client, standings, jornadas, cached_histories=cached_histories
    )
    mercado_jugadores, full_histories, market_refreshed = fetch_all_players_market_radar(
        client,
        squads_by_team,
        standings,
        fresh_histories=fresh_xi_histories,
        cached_histories=cached_histories,
        cached_last_date=cached_last_date,
        force_refresh_market=force_refresh_market,
        preserve_history_pids=set(jugadores_meta.keys()),
    )
    if market_refreshed or not HISTORY_OUTPUT_PATH.is_file():
        save_market_history_json(full_histories, HISTORY_OUTPUT_PATH)

    next_week_num = to_int((next_week_info or {}).get("numero"), 0) or (
        (jornadas[-1] + 1) if jornadas else (current_week + 1)
    )
    clubes_escudos, proximos_partidos, clubes_nombres = fetch_next_fixtures_and_club_badges(
        client, next_week_num
    )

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
        team_xi_vals = xi_values_by_team.get(team["equipo_id"], {})
        team_xi_counts = xi_counts_by_team.get(team["equipo_id"], {})
        team_xi_lineups = xi_lineups_by_team.get(team["equipo_id"], {})

        puntos_por_jornada: dict[str, int] = {}
        puntos_acumulados: dict[str, int] = {}
        valor_xi_por_jornada: dict[str, int] = {}
        eficiencia_por_jornada: dict[str, float] = {}
        alineaciones_por_jornada: dict[str, list[list[Any]]] = {}
        acumulado = 0
        sum_pts_con_xi = 0
        sum_val_xi = 0
        jornadas_con_xi = 0

        for j in jornadas:
            pts = int(team_weeks.get(j, 0))
            xi_val = int(team_xi_vals.get(j, 0))
            acumulado += pts
            puntos_por_jornada[str(j)] = pts
            puntos_acumulados[str(j)] = acumulado
            valor_xi_por_jornada[str(j)] = xi_val
            if j in team_xi_lineups:
                alineaciones_por_jornada[str(j)] = team_xi_lineups[j]

            if xi_val > 0 and team_xi_counts.get(j, 0) > 0:
                eficiencia_por_jornada[str(j)] = round(pts / (xi_val / 10_000_000), 2)
                sum_pts_con_xi += pts
                sum_val_xi += xi_val
                jornadas_con_xi += 1
            else:
                eficiencia_por_jornada[str(j)] = 0.0

        valor_medio_xi = int(round(sum_val_xi / jornadas_con_xi)) if jornadas_con_xi else 0
        eficiencia_xi_temporada = (
            round(sum_pts_con_xi / (sum_val_xi / 10_000_000), 2)
            if sum_val_xi > 0
            else 0.0
        )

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
        plantilla = squads_by_team.get(team["equipo_id"], [])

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
                "valor_medio_xi": valor_medio_xi,
                "eficiencia_xi": eficiencia_xi_temporada,
                "puntos_ultima_jornada": ultima_jornada_pts,
                "media_por_jornada": media_jornada,
                "mejor_jornada": mejor_jornada,
                "num_jugadores": len(plantilla),
                "plantilla": plantilla,
                "puntos_por_jornada": puntos_por_jornada,
                "puntos_acumulados": puntos_acumulados,
                "valor_xi_por_jornada": valor_xi_por_jornada,
                "eficiencia_por_jornada": eficiencia_por_jornada,
                "alineaciones_por_jornada": alineaciones_por_jornada,
            }
        )

    return {
        "meta": {
            "liga_id": str(league_id),
            "liga_nombre": league_name,
            "actualizado_en": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "ultima_jornada": jornadas[-1] if jornadas else current_week,
            "total_participantes": len(clasificacion_final),
            "proxima_jornada": next_week_info,
        },
        "jornadas": jornadas,
        "jugadores_meta": jugadores_meta,
        "clubes": clubes_nombres,
        "clubes_escudos": clubes_escudos,
        "proximos_partidos": proximos_partidos,
        "clasificacion": clasificacion_final,
        "mercado": mercado,
        "mercado_jugadores": mercado_jugadores,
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
        "--generar-pines",
        action="store_true",
        help="Genera PINs secretos de 4 dígitos para apostar y guarda su hash en Supabase",
    )
    parser.add_argument(
        "--forzar-pines",
        action="store_true",
        help="Usado junto a --generar-pines para regenerar todos los PINs existentes",
    )
    parser.add_argument(
        "--recalcular-cuotas",
        action="store_true",
        help="Recalcula en Supabase las cuotas de la próxima jornada con el motor Monte Carlo (si no hay apuestas)",
    )
    parser.add_argument(
        "--forzar-mercado",
        action="store_true",
        help="Fuerza la descarga completa del historial diario de mercado de los ~894 jugadores",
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
    sb_url = os.environ.get("SUPABASE_URL", "").strip()
    sb_anon = os.environ.get("SUPABASE_ANON_KEY", "").strip()
    sb_service = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()

    if args.generar_pines:
        if is_placeholder(sb_url) or is_placeholder(sb_service):
            print("❌ Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en tu archivo '.env'.")
            return 1
        if not OUTPUT_PATH.is_file():
            print("❌ Todavía no existe datos.json. Ejecuta primero 'python fetch_league.py'.")
            return 1
        datos_local = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
        try:
            rc = generate_manager_pins(
                datos_local, sb_url, sb_service, force_regenerate=args.forzar_pines
            )
            if not is_placeholder(sb_anon):
                datos_local.setdefault("meta", {})["supabase"] = {
                    "url": sb_url.rstrip("/"),
                    "anon_key": sb_anon,
                }
                OUTPUT_PATH.write_text(
                    json.dumps(datos_local, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            return rc
        except Exception as exc:
            print(f"❌ Error conectando con Supabase: {exc}")
            return 1

    if args.recalcular_cuotas:
        if is_placeholder(sb_url) or is_placeholder(sb_service):
            print("❌ Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en tu archivo '.env'.")
            return 1
        if not OUTPUT_PATH.is_file():
            print("❌ Todavía no existe datos.json. Ejecuta primero 'python fetch_league.py'.")
            return 1
        datos_local = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
        fc = FantasyClient(
            token="" if is_placeholder(token) else token,
            refresh_token="" if is_placeholder(refresh_token) else refresh_token,
            api_base=api_base,
        )
        fc.ensure_fresh_token()
        try:
            return recalculate_open_markets(datos_local, sb_url, sb_service, fantasy_client=fc)
        except Exception as exc:
            print(f"❌ Error recalculando cuotas en Supabase: {exc}")
            return 1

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

        datos = build_datos_json(client, league_id, force_refresh_market=args.forzar_mercado)
        if not is_placeholder(sb_url) and not is_placeholder(sb_anon):
            # Solo guardamos en datos.json la URL y la clave pública (publishable/anon), NUNCA la service_role
            datos["meta"]["supabase"] = {
                "url": sb_url.rstrip("/"),
                "anon_key": sb_anon,
            }
        if not is_placeholder(sb_url) and not is_placeholder(sb_service):
            try:
                sync_supabase_betting(datos, sb_url, sb_service, fantasy_client=client)
            except Exception as sb_exc:
                print(f"⚠️  Aviso al sincronizar Casa de Apuestas en Supabase: {sb_exc}")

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
