"""Validate live Volcano sessions. The account API also checks token revocation."""
import base64
import binascii
import json
import os
from http.client import HTTPException, HTTPSConnection

from common import ApiError, UUID_RE


def unauthorized():
    return ApiError(401, "UNAUTHENTICATED", "Inicia sesión para continuar.")


def unavailable():
    return ApiError(503, "AUTH_UNAVAILABLE", "No se pudo verificar la sesión.", retryable=True)


def fetch_user(token):
    # A fixed TLS origin keeps credentials out of redirects and caller-selected hosts.
    conn = HTTPSConnection("api.volcano.dev", timeout=4)
    try:
        conn.request("GET", "/auth/user", headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
        response = conn.getresponse()
        if response.status in (401, 403):
            raise unauthorized()
        if response.status != 200:
            raise unavailable()
        body = response.read(65537)
        if len(body) > 65536:
            raise unavailable()
        data = json.loads(body)
        if not isinstance(data, dict):
            raise unavailable()
        user = data.get("user", data)
        if not isinstance(user, dict) or not isinstance(user.get("id"), str):
            raise unavailable()
        return user
    except (OSError, ValueError, HTTPException) as error:
        raise unavailable() from error
    finally:
        conn.close()


def authenticate(headers):
    authorization = next((value for key, value in headers.items() if key.lower() == "authorization"), "")
    if not isinstance(authorization, str):
        raise unauthorized()
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.isascii() or not token.isprintable() or " " in token or len(token) > 8192:
        raise unauthorized()
    try:
        _, payload, _ = token.split(".")
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (ValueError, binascii.Error, UnicodeError) as error:
        raise unauthorized() from error
    # These checks only reject. No claim authorizes a request until Volcano
    # validates this exact bearer token and returns the same user.
    if (not isinstance(claims, dict) or claims.get("project_id") != os.environ["VOLCANO_PROJECT_ID"]
            or not claims.get("session_id") or claims.get("role") not in ("user", "authenticated")
            or not isinstance(claims.get("sub"), str) or not UUID_RE.fullmatch(claims["sub"])):
        raise unauthorized()
    account = fetch_user(token)
    email = account.get("email")
    if (account.get("id") != claims["sub"] or not isinstance(email, str) or "@" not in email
            or email.rsplit("@", 1)[-1].lower() in ("anonymous.volcano.internal", "volcano.local")):
        raise unauthorized()
    return account
