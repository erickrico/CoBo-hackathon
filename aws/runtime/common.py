import re
from datetime import datetime, timezone
from uuid import uuid4

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I)


class ApiError(Exception):
    def __init__(self, status, code, message, *, fields=None, details=None, retryable=False):
        super().__init__(message)
        self.status = status
        self.body = {"error": {"code": code, "message": message, "retryable": retryable,
                               "details": {"fields": fields} if fields is not None else details}}


def invalid(field, reason):
    return ApiError(400, "VALIDATION_FAILED", "Revisa los datos marcados.", fields={field: reason})


def not_found():
    return ApiError(404, "NOT_FOUND", "No se encontró el recurso.")


def uid():
    return str(uuid4())


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def text_value(data, key, maximum, minimum=1):
    value = data.get(key)
    if not isinstance(value, str):
        raise invalid(key, "must be a string")
    value = " ".join(value.split())
    if not minimum <= len(value) <= maximum:
        raise invalid(key, f"must contain {minimum} to {maximum} characters")
    return value


def boolean(data, key, default=None):
    value = data.get(key)
    if value is None:
        return default
    if type(value) is not bool:
        raise invalid(key, "must be a boolean")
    return value


def integer(data, key, minimum, maximum, default=None):
    value = data.get(key)
    if value is None:
        return default
    if type(value) is not int or not minimum <= value <= maximum:
        raise invalid(key, f"must be an integer from {minimum} to {maximum}")
    return value


def uuid_value(value, field="id"):
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise invalid(field, "must be a UUID")
    return value.lower()
