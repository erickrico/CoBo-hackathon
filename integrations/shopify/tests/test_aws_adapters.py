import base64

import boto3
import pytest
from botocore.stub import Stubber

from connector.common import Fault, encoded
from connector.security import KmsCipher
from connector.store import DynamoStore


def test_dynamodb_write_is_conditional_and_reads_are_consistent():
    db = boto3.resource('dynamodb', region_name='us-east-1', aws_access_key_id='fixture', aws_secret_access_key='fixture')
    table = db.Table('fixture-ledger')
    store = DynamoStore(table)
    with Stubber(table.meta.client) as stub:
        stub.add_response('get_item', {}, {'TableName': 'fixture-ledger', 'Key': {'pk': 'sale#one'}, 'ConsistentRead': True})
        assert store.get('sale#one') is None
        stub.add_response('put_item', {}, {'TableName': 'fixture-ledger',
            'Item': {'pk': 'sale#one', 'revision': 1, 'document': '{"_rev":1,"state":"queued"}'},
            'ConditionExpression': 'attribute_not_exists(pk)'})
        store.put('sale#one', {'state': 'queued'})
        stub.add_client_error('put_item', service_error_code='ConditionalCheckFailedException', expected_params={
            'TableName': 'fixture-ledger', 'Item': {'pk': 'sale#one', 'revision': 2, 'document': '{"_rev":2,"state":"submitting"}'},
            'ConditionExpression': 'revision = :r', 'ExpressionAttributeValues': {':r': 1}})
        with pytest.raises(Fault, match='concurrent_update'):
            store.put('sale#one', {'state': 'submitting'}, revision=1)


def test_kms_requires_merchant_and_shop_context_on_encrypt_and_decrypt():
    client = boto3.client('kms', region_name='us-east-1', aws_access_key_id='fixture', aws_secret_access_key='fixture')
    cipher = KmsCipher(client, 'fixture-key')
    tokens = {'access_token': 'fixture-token', 'refresh_token': 'fixture-refresh'}
    context = {'merchant': 'merchant-one', 'shop': 'fixture.myshopify.com'}
    with Stubber(client) as stub:
        stub.add_response('encrypt', {'CiphertextBlob': b'encrypted'}, {'KeyId': 'fixture-key',
            'Plaintext': encoded(tokens), 'EncryptionContext': context})
        ciphertext = cipher.encrypt(tokens, 'merchant-one', 'fixture.myshopify.com')
        assert ciphertext == base64.b64encode(b'encrypted').decode()
        stub.add_response('decrypt', {'Plaintext': encoded(tokens)}, {'KeyId': 'fixture-key',
            'CiphertextBlob': b'encrypted', 'EncryptionContext': context})
        assert cipher.decrypt(ciphertext, 'merchant-one', 'fixture.myshopify.com') == tokens
