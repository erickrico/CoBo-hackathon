# Merchant onboarding through Pey: feasibility for CoBo

Verified **2026-11-22** against public primary sources and the current workspace. **Embedded bank registration is documented; fully embedded merchant onboarding and CoBo's authorization to launch it publicly are not established.** API capability alone does not establish third-party authorization.

Scope: read-only research; no provider calls with credentials, portal access, registrations, keys, charges, configuration changes or contacts. Only this document was changed. The owner reports their account was already created in the portal and is pending: **do not POST it again**. The earlier [access check](../backend/pey-access-check.md) predates that update; its “no owner account” finding is no longer current. Its other observations were not reverified. Deployment status in the older [next-step](../backend/live-payment-next.md) and [milestone](../backend/live-payment-milestone.md) documents is not a current deployment audit.

| Finding | Classification | Evidence and consequence |
| --- | --- | --- |
| Register receiving accounts from CoBo's backend | **Confirmed** | [Register Bank Account](https://docs.pey.mx/en/docs/api/register-bank-account/) documents `POST /bank-account` under an API key, followed by status reads. Merchant portal interaction is not part of that endpoint. |
| Multiple destinations under one key | **Supported technically** | The [key tutorial](https://docs.pey.mx/en/docs/tutorials/getting-started/create-an-api-key/) explicitly describes programmatic accounts and selecting their IDs. Its one linked CoDi account is the default, not evidence of a one-registration limit. No numeric account limit is published. Permission to use other merchants' accounts is a separate issue below. |
| CoBo is already authorized for public merchant onboarding | **Unknown / conditional** | No CoBo-specific signed agreement or written approval was supplied. See the contractual distinctions below. |
| Every merchant needs a Pey login and API key | **Not established** | Public setup instructions concern the key owner. The registration request has no merchant login/key fields. That does not establish that four bank fields satisfy all merchant validation. |
| All merchant acceptance and verification can happen inside CoBo | **Unknown** | The public OpenAPI exposes no merchant-profile, document-upload, acceptance-record or verification-workflow endpoint. Pey must specify the approved platform process. |
| Activation is immediate | **No** | [Bank Account type](https://docs.pey.mx/en/docs/types/bank-account/) describes up to five business days. Pending registration cannot receive through the documented account-ID flow. |
| Existing portal account can be automatically imported | **Unknown** | [GET account](https://docs.pey.mx/en/docs/api/get-bank-account/) is documented for API-registered accounts belonging to the calling key. Portal-to-key visibility and adoption are not documented. |

**Exact registration contract.** The current [OpenAPI](https://docs.pey.mx/openapi.json), version `2026-10-20`, specifies `POST https://api.pey.mx/bank-account`, Bearer authentication, JSON body, and these required fields:

| Field | Meaning / constraint | CoBo mapping |
| --- | --- | --- |
| `alias` | Friendly account label, 1–255 characters | `merchant.business_name` |
| `name` | Full legal account-holder name, 1–255 characters | `holderName`; never substitute the shop's display name |
| `clabe` | 18 digits, valid checksum, bank with CoDi enabled | Validated merchant input |
| `entity` | `PERSON` or `BUSINESS`, according to account ownership | Individual legal holder versus legal entity |

There is no `businessDisplayName` request field. A sole trader's shop name does not make the account `BUSINESS`. The response is HTTP 200 with `id` and `codiStatus`. No idempotency header, account-list/search, import, transfer-between-keys or profile/KYC endpoint is documented. `taxId` appears in read responses despite being absent from the registration request schema: do not invent an RFC input contract.

The [status definitions](https://docs.pey.mx/en/docs/types/bank-account/) distinguish `PENDING` (received), `PROCESSING` (Banxico registration underway), `ACTIVE` (usable) and `ERROR` (inspect `errorMessage`). Persist the returned ID and poll it. The [activation webhook](https://docs.pey.mx/docs/webhooks/bank-account/updated/) fires only on `ACTIVE`, not for pending, processing or errors; its `ownerType: API_KEY` / `ownerId` identify the provider resource owner, not the legal bank holder. No separate activation API is documented. Five business days is the published expectation, not evidence that a particular account will activate successfully.

**Contractual distinctions.** [Pey's API terms](https://pey.mx/legal/terminos-api), updated 13 October 2026, state:

- Annex A: integrators are legal entities or individuals with business activity; §2.6 requires eligible CoDi receiving accounts.
- §3.2: production registration includes legal name, entity type and validated destinations; additional identity, corporate or fiscal evidence may be requested. This is the **key owner's production profile**, not automatic validation of every merchant.
- §3.5 permits software providers' own production credentials for client registration with the holder's authorization; technical validation may apply.
- §§3.3, 5.2(d), 5.4 and Annex C.2 separately require prior written platform authorization through a **Contrato Particular**. Each merchant must register, validate, accept the terms and receive only into its own account; pooling is prohibited.
- §3.8 is the alternative merchant-owned-key model: merchant ownership, binding provider obligations and notice to Koshi.
- §1.5 places the contract and terms above documentation; §5.6 and Annex C govern eligible activities.

**Assessment:** obtain written clarification of §3.5 versus §5.4; holder consent alone is insufficient evidence of platform approval. Neither a successful POST nor `ACTIVE` proves completion of the distinct contractual process. This is an evidence assessment, not a determination of CoBo's legal status.

The [tutorial](https://docs.pey.mx/en/docs/tutorials/getting-started/create-an-api-key/) has the key owner create a portal profile, add a payment account and create a key. It does **not** say each merchant using a platform key must repeat those steps. Conversely, it supplies no embedded acceptance/KYC process. “No merchant portal” is therefore a plausible product design requiring Pey's confirmation, not a promise CoBo can currently make. Do not interpret [“sin abrir una cuenta ni un monedero con pey”](https://docs.pey.mx/) as eliminating service registration: that page describes direct bank settlement.

**Bank enrollment and the payer.** Pey's registration page says Pey registers the receiving account with Banxico. The documents do not establish that every receiver must first activate CoDi manually in their bank app, or that Pey registration removes all bank-specific prerequisites. Confirm the actual receiving bank/account's eligibility with Pey; do not instruct the owner to repeat enrollment speculatively. Banxico's [FAQ](https://www.codi.org.mx/secundarias/preguntas_frecuentes.html) distinguishes deposit-account validation and bank-specific access problems.

The payer still uses their financial institution's app: enroll in CoDi if required, enter its payment function, scan/import the QR, review beneficiary/amount/concept and authorize using the bank's authentication. A push notification similarly leads into the bank app. CoBo cannot replace payer approval with a merchant action. Sources: [Banxico payment guide](https://www.codi.org.mx/secundarias/pagar.html) and [enrollment/payment tutorial](https://www.banxico.org.mx/sistemas-de-pago/d/%7B650AD156-3CCC-C2CC-8278-B6F50804B691%7D.pdf).

**Reconcile the owner's existing pending account without registering again.** Recommended operator procedure, not an executed change:

1. Obtain the existing provider account ID and its owner/key association through the owner's restricted portal record or Pey support. Do not enumerate IDs, search by secret CLABE, or create a fresh registration to discover it.
2. With the intended server key, read that exact ID. A 404 is ambiguous between nonexistent and wrong-key resources; it does not authorize another POST. Ask Pey to provide the supported association/migration route if the portal object is outside the API namespace. Merely binding a default account is not documented to solve this.
3. If readable, privately match full CLABE, legal holder, entity and provider ID. Import into a separately reviewed, service-only CoBo operation bound to the authenticated merchant and correct environment; retain provenance and pending status. Wait for actual `ACTIVE` before enabling payments. Keep sensitive values out of logs and tickets.
4. Preserve explicit `bankAccountId` on every QR. Do not bypass the recipient checks by omitting it and relying on the key's default account.

The [existing recovery function](../../volcano/functions/_shared/backend/services/jobs.js) only adopts signed activation events into matching `SUBMITTING`/`SUBMISSION_UNKNOWN` attempts, with alias and creation-time checks. It cannot import an unrelated prior portal registration. Do not fabricate an unknown attempt to satisfy those checks. The [client](../../volcano/functions/_shared/pey/client.js) already supports ID reads and private full-CLABE comparison; the missing piece is a reviewed adoption workflow and documented portal compatibility.

**Concrete inconsistencies and product gaps.**

| Evidence | Assessment / minimal response |
| --- | --- |
| Legal ownership versus shop name | Current [bank submit](../../volcano/functions/_shared/backend/services/merchant.js) maps the fields correctly. [iOS](../../apps/ios/CoBo/Core/Models.swift) labels the holder as full name or razón social. Preserve that distinction; explain that a trade name is only a label. |
| Ownership checkbox versus onboarding completeness | [ReviewAccountView](../../apps/ios/CoBo/Features/Onboarding/OnboardingFlow.swift) records registration authorization; backend saves its timestamp. This is not a versioned Pey-terms acceptance or evidence of verification. Add the acceptance and verification process Pey approves, including status and additional-information states. |
| Existing portal registration versus “Iniciar activación” | With no local account, submit would attempt POST. Add an operator-assisted “Ya registré mi cuenta” route and prevent submission for this owner's existing pending account. |
| One default account versus multiple account IDs | These are compatible API concepts, not a demonstrated contradiction. The portal's key binding alone does not describe access to API-created accounts. |
| Self-service marketing versus platform prerequisites | [Pey's API page](https://pey.mx/api-codi) advertises self-service integration. It does not establish CoBo-specific approval. Avoid public copy promising unconditional activation for any merchant. |
| Sandbox claims | [API marketing](https://pey.mx/api-codi) and [llms.txt](https://docs.pey.mx/llms.txt) describe test keys; current key tutorial says forthcoming. The indexed [testing tutorial](https://docs.pey.mx/en/docs/tutorials/getting-started/configure-codi-for-testing) and [API introduction](https://docs.pey.mx/en/docs/api/public-api) returned 404 in this check. Access remains unverified. |
| RFC in output, absent in POST input | A concrete schema/documentation gap; request the supported collection/verification mechanism rather than sending undocumented fields. |

**Recommended release route.** For the owner pilot, reconcile the already-created account and use the isolated, restricted pilot described in the milestone; retain its recipient, amount and settlement checks. This route exercises one eligible owner account and does not validate the third-party onboarding proposition. Do not represent pending registration as approval or make another registration attempt. Existing settlement-field and webhook-contract questions in the next-step audit remain outside this onboarding conclusion.

For general availability, pursue the platform route before opening registration to arbitrary merchants. Have Pey specify the commercial authorization, merchant evidence, acceptance, bank eligibility and operations process together. Build only the fields/statuses that process requires. The current [dependency setup](../../volcano/functions/_shared/backend/deps.js) uses one server key per deployment, and live submissions are pilot-gated; removing that gate is not a sufficient launch change. If Pey instead requires merchant-owned keys, use merchant isolation or design secure per-merchant credential routing and webhook ownership before offering it broadly. Never collect provider secrets in the mobile client.

**Questions for Pey — draft only; not sent.**

1. ¿Confirman que CoBo puede registrar múltiples comercios con su propia llave productiva? ¿Qué Contrato Particular y autorización previa requieren, y cómo se relacionan las cláusulas 3.5 y 5.4?
2. ¿Qué requisitos corresponden al perfil productivo de CoBo y cuáles a cada comercio? ¿Admiten personas físicas con actividad empresarial y cuentas PERSON, y qué evidencia valida titularidad y representación?
3. ¿Puede completarse todo el alta del comercio dentro de CoBo, sin usuario del portal ni llave propia? ¿Cómo registramos la aceptación versionada de sus términos y entregamos RFC, identificaciones o documentación adicional? ¿Hay endpoints o un procedimiento privado?
4. ¿El registro de Pey basta para habilitar la cuenta receptora, o qué activación previa exige cada banco? ¿Qué significa cada rechazo, cuánto tarda la validación y qué datos del beneficiario verá el pagador?
5. La cuenta del titular ya fue creada en el portal y está pendiente: ¿cómo obtenemos su ID y la hacemos consultable con la llave prevista, sin repetir POST? ¿Admite el API cuentas creadas en el portal y cambios de asociación entre llaves?
6. ¿Qué límites de cuentas por llave, reglas contra duplicados y recuperación de POST inciertos aplican? ¿Existe listado o consulta autorizada de registros? ¿Cómo recibimos cambios distintos de ACTIVE?
7. ¿Está disponible hoy el sandbox para CoBo y cuál es la guía vigente? ¿Qué validación técnica y lineamientos móviles deben aprobar antes del piloto y del lanzamiento público?

Evidence gaps: no current authenticated provider/API or portal check; no agreement, merchant validation record or written Pey response supplied; no end-to-end registration/import executed. Public evidence supports building toward embedded onboarding, but does not close those gaps.
