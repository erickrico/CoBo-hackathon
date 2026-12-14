import hashlib
import json
import re
from decimal import Decimal, InvalidOperation


class Fault(Exception):
    def __init__(self, code, status=409):
        self.code, self.status = code, status
        super().__init__(code)


class UnknownOutcome(Fault):
    def __init__(self):
        super().__init__('provider_outcome_unknown', 503)


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value):
        raise Fault('invalid_identifier', 400)
    return value


def remote_id(value):
    if isinstance(value, bool) or not re.fullmatch(r'[1-9][0-9]{0,15}', str(value)):
        raise Fault('invalid_remote_id', 400)
    return int(value)


def minor(value):
    if type(value) is not int or not 0 <= value <= 10**10:
        raise Fault('invalid_money', 400)
    return value


def amount_minor(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d+(?:\.\d+)?', value):
        raise Fault('invalid_provider_money')
    try:
        cents = Decimal(value) * 100
        if not cents.is_finite() or cents != cents.to_integral_value():
            raise Fault('unsupported_price_precision')
        return minor(int(cents))
    except InvalidOperation:
        raise Fault('invalid_provider_money') from None


def money(value):
    minor(value)
    return f'{value // 100}.{value % 100:02d}'
