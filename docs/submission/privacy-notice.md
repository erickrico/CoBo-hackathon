# Aviso de privacidad de CoBo

Última actualización: 14 de diciembre de 2026.

CoBo es una aplicación de punto de venta operada por Erick Rico. Para preguntas sobre tus datos o solicitudes de privacidad, escribe a **hey@erickri.co**.

## Datos que utiliza CoBo

Al crear una cuenta o iniciar sesión, CoBo utiliza tu identificador de cuenta, correo y nombre, junto con los datos del perfil de tu negocio que proporciones. Volcano Auth gestiona la autenticación. La app guarda los tokens de sesión en el Keychain del dispositivo.

Si conectas Pey, envías tu llave API live al backend autenticado de CoBo para generar y consultar cobros de tu negocio. La llave se almacena cifrada del lado del servidor mediante AWS KMS. No debe compartirse en reportes de soporte. CoBo procesa los importes, conceptos, referencias, estados de cobro y datos de venta necesarios para mostrar y verificar los pagos. La app no solicita las credenciales de acceso a la app bancaria del cliente.

Si autorizas Shopify o WooCommerce, CoBo procesa la conexión de tu tienda, productos, imágenes, variantes, precios e inventario. La integración utiliza los permisos autorizados para importar el catálogo y, cuando corresponde, registrar pedidos y actualizar inventario tras una venta confirmada. También procesamos los productos o imágenes que agregues directamente y los datos de ventas y propinas que registres.

Si activas las notificaciones, CoBo puede registrar el token de notificación de tu dispositivo para enviar actualizaciones de pago mediante Apple Push Notification service.

## Para qué se utilizan

Estos datos permiten autenticarte, separar la información de cada negocio, administrar su catálogo, generar cobros, conciliar sus resultados, mostrar ventas y sincronizar las integraciones que autorices. Los servicios pueden generar registros técnicos para operar y diagnosticar errores. Al reportar un problema, evita adjuntar llaves, contraseñas, números completos de cuenta o información innecesaria de clientes.

## Servicios que intervienen

CoBo utiliza AWS para su API y almacenamiento, Volcano para autenticación y alojamiento web, Pey para cobros CoDi, Apple para distribución y notificaciones, y las plataformas de comercio que conectes. Si eliges iniciar sesión con Google, Google participa en esa autenticación. Estos servicios procesan información conforme a sus propias condiciones y avisos; CoBo no controla la aplicación bancaria desde la que paga un cliente.

## Tus opciones y eliminación

Puedes cerrar sesión y administrar tus conexiones desde la app. Desconectar una tienda puede requerir resolver cobros o sincronizaciones pendientes para no perder la trazabilidad de una venta.

La app incluye una solicitud de eliminación de cuenta. El proceso del backend elimina o anonimiza el perfil, retira fotos y registros de dispositivos y elimina la conexión cifrada de Pey; puede conservar registros transaccionales y de conciliación para preservar la integridad de los pagos. No equivale a borrar los registros de Pey, Shopify, WooCommerce o tu banco. Si no puedes completar la solicitud o necesitas información sobre los datos conservados, escribe a **hey@erickri.co**.

Este aviso describe el funcionamiento de CoBo; no promete un plazo uniforme de retención o eliminación para servicios externos. Las solicitudes que requieran confirmar la titularidad se atenderán mediante el contacto indicado.
