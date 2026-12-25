# CyopnBot

Hola

## Pre-requisitos

Debe tener instalado en su equipo:

-   [Git](https://git-scm.com/downloads) (Si tiene algún conocimiento en Git; de lo contrario, puede descomprimir el ZIP)
-   [Visual Studio Code](https://code.visualstudio.com/) u otro editor de su preferencia
-   [Node.js](https://nodejs.org/en/)

## Comenzando

Para iniciar, veamos cómo abrir la consola de Windows y la terminal integrada en Visual Studio Code:

-   En Windows: use la combinación de teclas `Win + r`, escriba `cmd` y presione Enter para abrir la terminal del sistema.
-   En Visual Studio Code: use la combinación `Ctrl + ñ` para abrir la terminal integrada en la parte inferior del editor.

Ya en la terminal, escriba el comando (si utiliza Git):

```
git clone https://github.com/Cyopn/CyopnBotWha.git
```

O bien descargue, descomprima y abra el proyecto (carpeta raíz) en su editor (recomiendo Visual Studio Code).

**Nota**: Si está usando Visual Studio Code, cree una carpeta en la ubicación que prefiera, haga clic derecho y seleccione _Abrir con Code_ en el menú contextual; luego podrá ejecutar los comandos indicados.

## Instalando

Escriba `npm i` para instalar las dependencias. En Windows, cree el archivo `.env` a partir de la plantilla:

```
copy .envexample .env
```

Edite `.env` y configure, como mínimo:

-   `prefix`: símbolo o texto que se escribirá antes del nombre del comando, por ejemplo `!`.
-   `owner`: número del propietario de WhatsApp, incluido el código de país.
-   `bot`: número de WhatsApp que se vinculará con el bot.

También puede ajustar `port` (el puerto del servidor; la plantilla usa `4000`) y `channel` (el canal de anuncios). Algunas funciones necesitan opciones adicionales:

-   `admin_panel_user` y `admin_panel_password`: credenciales del panel administrativo.
-   `app_url`: dirección pública del servidor, necesaria para que otras personas puedan abrir los enlaces temporales de descarga y de selección de formatos de YouTube. Sin esta variable se usa `localhost`.
-   `youtube_cookies.txt` (opcional): archivo de cookies de YouTube en formato Netscape, ubicado en la raíz del proyecto. Se pasa a yt-dlp por ruta; si no está disponible o falla, el bot vuelve a intentar sin cookies. No compartas este archivo: contiene credenciales de sesión.
-   `token`: token de un bot de Telegram, requerido por el comando `stelegram`.
-   `py_cmd_img` y `py_cmd_vid`: comandos de Python usados por las conversiones de stickers a imagen o vídeo.

Durante la instalación se creará la carpeta `node_modules`, que contiene los paquetes necesarios.

<img src="https://imgur.com/JhU0MVZ.png" height="400px">

## Arrancando

Después de instalar dependencias y configurar `.env`, ejecute:

```
npm start
```

El servidor web se iniciará en el puerto configurado y el bot se conectará a WhatsApp. La primera vez, si el número todavía no está vinculado, aparecerá un código de vinculación en la terminal. En WhatsApp, abra **Dispositivos vinculados**, elija **Vincular con el número de teléfono** e introduzca ese código.

Los datos existentes en `db/` se importan automáticamente a `db/bot.sqlite` durante el primer inicio.

SQLite guarda ahora cada entidad en tablas relacionales con columnas consultables: por ejemplo, `access_users`, `access_groups`, `access_user_groups`, `level_progress`, las tablas de métricas, `error_events`, `suggestions` y `admin_audit`. Los valores anidados que antes estaban en `value_json` se migran a columnas o tablas relacionadas; al terminar la importación se eliminan las tablas genéricas antiguas. Los JSON de origen se conservan como respaldo.

Para migrar una instalación de producción, detenga el bot, haga una copia de seguridad de `db/`, despliegue esta versión e instale sus dependencias. Desde la carpeta del proyecto, ejecute `npm run migrate:sqlite -- --confirm-stopped`; el script verifica que todas las colecciones se importaron y que ya no existan las tablas antiguas con `value_json`. Después puede iniciar el bot normalmente.

Al completar la vinculación se creará `auth_info`, que contiene la sesión de WhatsApp. Consérvela para no tener que vincular el número de nuevo y no la compartas.

Si ocurre algún fallo, reinicie con `Ctrl+c` y vuelva a iniciar con `npm start`. El portal principal está en `http://localhost:4000/` (si usa el puerto de la plantilla) y reúne accesos a la administración de grupos, subbots y el panel del owner. El estado básico del servidor se consulta en `GET /health`.

## Control de acceso

El bot funciona con una blacklist: todos tienen acceso por defecto, excepto los grupos o personas bloqueados. Los siguientes comandos de acceso son exclusivos del propietario:

-   `!access allow group ID` / `!access allow user NUMERO` para quitar un bloqueo.
-   `!access deny group ID` / `!access deny user NUMERO` para bloquear.
-   `!access mode whitelist` / `!access mode blacklist` para cambiar el modo.
-   `!access pending` para consultar solicitudes y `!access approve ID` para autorizar una.
-   `!access status` para consultar el modo y los bloqueos.
-   `!access known` para consultar grupos y personas detectados automáticamente.

En los ejemplos se usa `!`; reemplácelo por el valor configurado en `prefix`.

En modo `blacklist`, todos tienen acceso salvo los grupos o personas bloqueados. En modo `whitelist`, pueden usar el bot los usuarios que comparten al menos un grupo con él o que hayan sido aprobados manualmente. Si alguien sin grupos escribe al bot, queda pendiente: el propietario recibe una notificación y la persona recibe un aviso de que está pendiente. Las notificaciones se limitan para evitar mensajes repetidos. El propietario conserva acceso; para el resto, un bloqueo tiene prioridad sobre la autorización.

La membresía se sincroniza al conectar y cuando WhatsApp notifica cambios en grupos o participantes. Los mensajes también actualizan el inventario de grupos y personas detectados. El endpoint `GET /access` permite consultar ese inventario y requiere las credenciales del panel.

El portal principal en `/` ofrece tarjetas para las herramientas de usuarios y owner; también se puede abrir en `/portal`. Cada herramienta conserva su propia autenticación. El panel Angular del owner está en `http://localhost:4000/admin` cuando se usa el puerto de la plantilla. `npm start` compila el frontend y luego inicia el bot y Express en el mismo proceso. Usa autenticación Basic: configura `admin_panel_user` y `admin_panel_password` en `.env`; sin esas variables el panel permanece bloqueado. Desde ahí se puede administrar grupos, personas y participantes; aprobar usuarios pendientes; activar o desactivar comandos; configurar los niveles por grupo; y controlar las sesiones de subbots. Los portales de grupos y subbots incluyen un enlace de regreso al portal principal.

Los administradores de los grupos pueden usar `http://localhost:4000/group-admin`. El acceso se verifica mediante un código de un solo uso enviado por WhatsApp al número ingresado; no requiere cuentas compartidas ni un proveedor de SMS. En producción, publica el portal detrás de HTTPS. El portal muestra solo los grupos donde ese número sea administrador, y los permisos se vuelven a verificar periódicamente y al cambiar participantes. Las sesiones duran hasta ocho horas y se invalidan al reiniciar el proceso.

Desde el portal se pueden configurar mensajes de bienvenida y despedida (`{name}` y `{group}`) y anti-spam por grupo. Cada cambio efectivo se anuncia en el chat del grupo e identifica al administrador por el número con el que inició sesión; si no hay cambios, no se envía aviso. El anti-spam está desactivado inicialmente; permite definir el límite de mensajes en una ventana y elegir entre avisar o eliminar, y no modera a los administradores del grupo. La eliminación requiere que el bot tenga permisos de administrador; si WhatsApp la rechaza, el bot avisa al participante. El panel principal `/admin` conserva su autenticación y permisos de propietario.

Un usuario también puede vincular su propio subbot con `!subbot` (alias `!jadibot` y `!serbot`) en un chat privado con el bot principal, o desde `http://localhost:4000/subbot-admin`. Puede elegir el método: código de vinculación de ocho caracteres o QR. En el portal, selecciona el método antes de crear la sesión; desde el chat, usa `!subbot code` o `!subbot qr` (sin argumento conserva el método de código). Ambos métodos vencen a los cinco minutos. La vinculación no concede permiso de uso: cada sesión queda pendiente y no procesa eventos, mensajes ni comandos hasta que el propietario la autorice. El propietario puede revisar y autorizar las solicitudes desde `/admin` o, en un chat privado con el bot principal, usando `!subbot pending`, `!subbot approve <ID>` y `!subbot revoke <ID>`; sustituye `!` por el `prefix` configurado. La autorización se concede manualmente y no incluye validación ni gestión de pagos. El usuario puede administrar la sesión, cambiar el prefijo y activar o desactivar comandos desde `/subbot-admin`; el portal muestra si sigue pendiente de aprobación. La sesión de acceso del portal se conserva en SQLite y no caduca al reiniciar el servidor; se revoca al usar **Cerrar sesión**. El navegador debe conservar la cookie de acceso. Al iniciar con `npm start`, se reconectan las sesiones de subbot habilitadas y autorizadas; las pendientes o revocadas no se inician. El propietario administra el límite de sesiones y puede detener, reiniciar o eliminar cualquier sesión desde `/admin`. Las sesiones comparten el proceso Node y se inician escalonadamente, con límite inicial de dos subbots; ajusta ese límite solo después de medir el uso real de memoria y CPU. Los subbots no procesan niveles, bienvenidas ni anti-spam y no pueden ejecutar comandos que modifiquen la configuración global del bot; estas funciones se mantienen en el bot principal para evitar datos compartidos o respuestas duplicadas.

Las credenciales de las sesiones se guardan por separado en `auth_subbots/`; protege esa carpeta como las credenciales de la cuenta principal y no la incluyas en respaldos o repositorios. Publica ambos portales solo mediante HTTPS. Si el propietario desactiva la creación, las sesiones existentes pueden seguir administrándose, pero no se pueden registrar nuevas.

En cada grupo, un administrador puede usar `!edwelcome` (alias `!edw`) para alternar la bienvenida. Al activarla, el bot publica el enlace al portal. Configura `app_url` en `.env` con el dominio público del servidor; si se deja vacío, el comando muestra una dirección local que no será accesible para otros administradores.

El panel también muestra métricas de mensajes y comandos, errores recientes, sugerencias y una bitácora administrativa. Las métricas se pueden filtrar por fechas, grupo o comando y exportar a CSV. Además, permite consultar el estado de conexión y sincronización, y descargar o restaurar respaldos de acceso. Estos respaldos incluyen únicamente configuración, grupos y usuarios: no incluyen `.env`, `auth_info` ni `auth_subbots/`.

El frontend vive en `admin-ui/` y consume la API autenticada de Express (`GET /api/admin/bootstrap`, `POST /api/admin/access`, `POST /api/admin/commands` y `POST /api/admin/restore`). Para desarrollar la interfaz con recompilación automática, inicia el bot con `npm start` y, en otra terminal, ejecuta `npm run watch:admin`; Express servirá las compilaciones actualizadas en el puerto `4000`.

<img src="https://i.imgur.com/Qthu0i5.png" height="400px">

## Funcionalidades adicionales

El comando `!help` muestra los comandos generales disponibles y sus alias. Algunas funciones disponibles son:

-   **Grupos:** `!edchat` permite cambiar entre el modo de solo administradores y el modo abierto; quien lo use y el bot deben ser administradores. `!tagall texto` menciona a los miembros con un mensaje personalizado y requiere que quien lo use sea administrador. `!edrank` activa o desactiva los niveles del grupo y requiere permisos de administrador.
-   **Administración de grupos:** los administradores verificados en `/group-admin` pueden configurar bienvenidas, despedidas y límites anti-spam para los grupos que administran.
-   **Subbots:** `!subbot code` vincula con código, `!subbot qr` muestra un QR y `/subbot-admin` ofrece ambos métodos; el owner debe autorizar cada sesión antes de su uso.
-   **Niveles:** `!level` muestra el nivel y la experiencia; `!rank` muestra el top de miembros. El progreso se basa en los mensajes y el sistema debe estar activado en el grupo.
-   **Stickers y conversiones:** `!sticker` crea un sticker a partir de una imagen, vídeo o GIF; `!attp texto` crea un sticker de texto; `!stickeraudio` crea stickers con audio. También están disponibles `!toaudio`, `!toimg` y `!tovideo` para conversiones. `toimg` y `tovideo` requieren configurar sus comandos de Python en `.env`.
-   **Descargas:** hay comandos para obtener contenido de Instagram, Facebook, TikTok y X/Twitter. `!youtube enlace` ofrece una página para elegir formato para sitios compatibles con yt-dlp; `!ytmp3 enlace` y `!ytmp4 enlace` crean enlaces temporales para YouTube. Los enlaces deben usar un `app_url` accesible por quienes los recibirán y caducan después de una hora.
-   **Texto y audio:** `!tts texto` genera audio; `!lang` muestra los idiomas disponibles. También se incluyen comandos para consultar letras de canciones, enviar memes y enviar sugerencias al desarrollador.
-   **Stickers de Telegram:** `!stelegram enlace_del_paquete` permite enviar stickers de un paquete de Telegram. Usa el enlace directo `https://t.me/addstickers/...` y configura `token` en `.env`.

## Para terminar

Esta versión incluye un sistema para depurar errores: se notificará al usuario y se enviará información detallada al administrador ([owner](./.envexample)). También se generan registros de actividad para ayudar a diagnosticar problemas.

Si tiene algún problema, sugerencia o desea colaborar, contácteme:

-   [WhatsApp](https://wa.me/+525633592644)
-   [Instagram](https://instagram.com/Cyopn_)

## Desarrollo

Escrito en JavaScript usando Node.js y el socket [baileys](https://github.com/WhiskeySockets/Baileys) para controlar WhatsApp.

## Autor

-   Juan Antonio - _Trabajo inicial_ - [Cyopn](https://github.com/Cyopn/)

El proyecto se ofrece para uso libre y se desarrolla sin fines de lucro.

Cyopn.
