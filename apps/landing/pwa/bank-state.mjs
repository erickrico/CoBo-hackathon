// Native CLABE control digit and server-derived activation decisions.
export function validClabe(value) {
  if (!/^[0-9]{18}$/.test(value)) return false;
  const weights = [3, 7, 1];
  const sum = [...value.slice(0, 17)].reduce((total, digit, index) => total + Number(digit) * weights[index % 3] % 10, 0);
  return (10 - sum % 10) % 10 === Number(value[17]);
}

export function bankRegistrationAllowed(snapshot) {
  return Boolean(snapshot?.merchant && snapshot.capabilities?.paymentMode === 'live' &&
    snapshot.capabilities?.providerEnvironment === 'production' &&
    snapshot.activation?.access?.registrationEnabled === true &&
    snapshot.activation?.bankSubmission === 'allowed' && snapshot.activation?.recovery?.canResubmit === true &&
    ['needs_bank_account', 'error'].includes(snapshot.activation?.state));
}

export function bankRequest(form = {}, idempotencyKey) {
  const holderName = typeof form.holderName === 'string' ? form.holderName.trim() : '';
  const clabe = typeof form.clabe === 'string' ? form.clabe.replace(/\s/g, '') : '';
  if (holderName.length < 2 || holderName.length > 255) throw Error('Escribe el nombre del titular o la razón social.');
  if (!validClabe(clabe)) throw Error('Revisa los 18 dígitos de tu CLABE.');
  if (!['PERSON', 'BUSINESS'].includes(form.entity)) throw Error('Elige el tipo de cuenta.');
  if (form.ownershipConfirmed !== true) throw Error('Confirma que eres titular o representante autorizado.');
  return { holderName, clabe, entity: form.entity, ownershipConfirmed: true, idempotencyKey };
}

export function bankAttemptResolved(attempt, snapshot) {
  // An old snapshot (especially an earlier ERROR account) cannot settle a newer unanswered POST.
  return Boolean(attempt && snapshot?.bankAccount?.id && snapshot.bankAccount.id !== attempt.beforeBankId);
}

export function bankOutcome(snapshot, attempt) {
  if (attempt && !bankAttemptResolved(attempt, snapshot)) return 'submission_unknown';
  return snapshot?.activation?.state || 'unavailable';
}
