# Probar CoBo — guía para el jurado

Última actualización: 15 de diciembre de 2026. Contacto: hey@erickri.co.

## Acceso

- Caja móvil para el jurado: **[www.cobo.run/app](https://www.cobo.run/app)**. Página y manifiesto PWA accesibles públicamente, verificados el 15 de diciembre de 2026. También está el **[acceso de respaldo en AWS](https://02a6bh02k7.execute-api.us-east-2.amazonaws.com/app)**.
- Sitio y video de demostración: [www.cobo.run](https://www.cobo.run/).
- Aplicación: iPhone/iPad mediante TestFlight. **El enlace público externo está pendiente de confirmación.** La revisión de Apple y la disponibilidad para testers externos son pasos distintos de subir el archivo.
- Build 0.1.0 (2026121210): archivo aceptado por Apple; revisión beta externa y acceso público aún pendientes.
- Código público: [CoBo-hackathon](https://github.com/erickrico/CoBo-hackathon).
- Aviso de privacidad: [www.cobo.run/privacy](https://www.cobo.run/privacy).
- La tienda de Erick no requiere invitación ni inicio de sesión. La simulación web se retiró; sus enlaces anteriores regresan al inicio. La web también incluye un flujo separado para tu propio comercio: Google/correo, perfil, activación Pey o posponer, llave propia en Ajustes y Shopify o catálogo vacío. La activación y los cobros dependen de permisos verificados por el servidor; no se garantiza habilitación inmediata. El inicio de sesión del piloto y las lecturas autenticadas se verificaron; el regreso desde Google también se verificó en producción. La configuración completa de banco/llave/tienda de una cuenta nueva aún requiere aceptación.
- Para la app nativa, puedes crear/iniciar sesión con tu propia cuenta. Las credenciales de una cuenta de revisión preparada se entregan por un canal privado, nunca en este repositorio.

## Primero: probar desde el navegador

1. Abre la caja móvil en Safari o Chrome. En Safari puedes usar **Compartir → Agregar a inicio** para instalar el acceso PWA; la prueba en un iPhone físico aún debe confirmarse.
2. Para tu propio negocio, elige **Continuar con Google** o **Continuar con correo** y completa el perfil. Configura Pey si tu cuenta tiene permiso o pospón ese paso; puedes agregar tu propia llave en Ajustes. Conecta Shopify o empieza con un catálogo vacío.
3. Para probar la tienda de revisión, vuelve al inicio y elige **Probar la tienda de Erick** para consultar su catálogo Shopify autorizado. Revisa fotos, precios y variantes; suma productos y comprueba el total. Puedes detenerte antes de generar el QR.
4. Solo si acuerdas un pago real, confirma primero el monto exacto. La caja acepta entre **$0.01 y $30 MXN por cobro**, con límite también en el servidor. El dinero se dirige a Tienda de Erick; verifica el destinatario en tu banco. No necesitas ni debes recibir la llave Pey del dueño.
5. Tras un pago, consulta la confirmación y la venta. No vuelvas a cobrar ante un resultado incierto. Un pedido Shopify o actualización de inventario debe comprobarse por separado.

La opción Tienda de Erick no inicia sesión como el comerciante ni permite conectar otra tienda. El historial es propio de ese navegador y origen; cambiar entre el dominio principal y AWS, o borrar datos del navegador, no conserva las mismas referencias. Cerrar el QR no lo cancela en Pey.

Los estilos y la animación se aproximan a la app nativa y respetan la preferencia de movimiento reducido. Safari no ofrece aquí los hápticos ni el movimiento por inclinación de la app nativa.

## App nativa: qué necesitas

Un dispositivo compatible con el build de TestFlight y conexión a internet. Para probar la integración completa: una cuenta de Pey con una llave live y una cuenta CoDi receptora propias, acceso autorizado a una tienda Shopify y, para pagar, una app bancaria compatible con CoDi. Sin esos recursos puedes revisar los flujos disponibles, pero no completar un pago real ni autorizar una tienda ajena.

No uses la sesión, llave o cuenta bancaria personal del desarrollador. No compartas llaves ni contraseñas en capturas, videos o reportes.

## 1. Iniciar sesión

Instala la versión externa publicada e inicia sesión con Google o con correo, según las opciones visibles. Completa tu nombre/perfil si se solicita. La sesión debe abrir Caja o el paso de configuración correspondiente a tu cuenta.

Una etiqueta **DEMO**, un QR no pagable o **Simular pago (demo)** indican una demostración. Ese flujo no envía dinero y no cuenta como prueba de la integración live.

## 2. Conectar Pey

En **Conecta tu cuenta de Pey**, copia desde tu portal de Pey la llave live vinculada a la cuenta CoDi de tu negocio. Pégala en el campo protegido y confirma la titularidad antes de tocar **Conectar mi cuenta**.

El backend valida la llave y guarda la conexión cifrada. No basta con ver una conexión guardada: la cuenta debe estar habilitada para cobrar. Si la app muestra que no está disponible, registra el mensaje y detén la prueba de cobro; no reemplaces la llave por una del equipo.

## 3. Importar Shopify

Abre **Ajustes → Tienda en línea → Shopify**, ingresa el dominio de una tienda elegible que controles y toca **Conectar mi tienda**. Autoriza en Shopify con una cuenta que tenga los permisos necesarios y vuelve a CoBo al terminar. La instalación en tiendas externas arbitrarias depende de la distribución de la app Shopify y todavía no está verificada; solicita acceso a una tienda de revisión autorizada si tu tienda no es elegible.

Espera a que termine la importación. Caja debe mostrar los productos, precios, imágenes y variantes importados. Compara un producto con Shopify. Puedes arrastrar hacia abajo desde la parte superior para actualizar. Si la autorización quedó incompleta, revisa el estado y utiliza la opción de volver a autorizar que muestre la app.

WooCommerce no forma parte de la ruta recomendada: su código y tienda local están en el repositorio, pero su disponibilidad en el backend piloto debe confirmarse por separado.

## 4. Crear y pagar una venta

Agrega uno o dos productos en Caja y revisa el total, o abre **Cobro rápido** e ingresa un monto. Acuerda explícitamente el monto pequeño de la prueba con quien pagará antes de generar un cobro. Para productos, confirma que el precio de la tienda también sea el previsto.

Genera el QR y págalo desde la app bancaria compatible. Espera la confirmación de CoBo; revisa la venta en el historial y el abono en la cuenta receptora. Un QR visible no sustituye la confirmación del pago.

Después de **Nuevo cobro**, Caja debe volver a mostrar el catálogo. Para una venta con productos Shopify, revisa también el pedido y el inventario en Shopify: la sincronización es posterior a la confirmación y puede requerir revisión.

## 5. Estados pendientes y recuperación

Si un cobro tarda o el resultado es incierto, consulta su estado antes de crear otro. No vuelvas a cobrar al cliente por un problema de navegación. La app puede impedir desconectar una tienda mientras existan cobros o sincronizaciones por resolver. No borres los datos ni desinstales para forzar la desconexión.

Salir del QR o cancelar una venta local no revoca el QR del proveedor. Ante una discrepancia, conserva el folio y reporta versión/build, pasos, estado esperado y observado; oculta datos personales, llaves, saldos y números de cuenta.

## Criterios de aceptación

- Caja web y manifiesto públicos; navegación móvil, indicadores de carga y barra compacta comprobados sin crear cargos durante esas pruebas.
- Catálogo de Tienda de Erick visible y límite de $30 MXN aplicado a la ruta real.
- Enlace TestFlight externo accesible sin invitación individual y build instalable.
- Inicio de sesión de una cuenta de revisión nueva.
- Conexión de su propia llave Pey y habilitación de cobros verificada.
- Autorización Shopify, regreso a CoBo e importación comprobados.
- Venta y cobro rápido con monto explícitamente acordado; confirmación y registro comprobados.
- Catálogo visible al volver a Nuevo cobro; pedido/inventario Shopify comprobados por separado.

Los tests de código no sustituyen estos pasos en el entorno publicado.
