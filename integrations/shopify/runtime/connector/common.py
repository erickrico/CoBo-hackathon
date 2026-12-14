import hashlib
import json
import re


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


def shop_domain(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]*\.myshopify\.com', value):
        raise Fault('invalid_shop', 400)
    return value


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value):
        raise Fault('invalid_identifier', 400)
    return value


def gid(value, kind):
    if not isinstance(value, str) or not re.fullmatch('gid://shopify/' + kind + r'/[0-9]+', value):
        raise Fault('invalid_' + kind, 400)
    return value


def minor(value):
    if type(value) is not int or value < 0 or value > 10**10:
        raise Fault('invalid_money', 400)
    return value


def money(value):
    minor(value)
    return {'shopMoney': {'amount': f'{value // 100}.{value % 100:02d}', 'currencyCode': 'MXN'}}
