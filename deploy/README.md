# Despliegue en AWS · configuración y secretos

Patrón EC2 de Subvfy: una EC2 con Docker (API y PostgreSQL), CloudFront delante y ficheros en S3. La configuración de cada entorno vive en **SSM Parameter Store**, en `/albaydar/<entorno>/`, con `<entorno>` = `beta` o `produccion`. Nunca va en el repositorio ni en GitHub.

## Acceso a AWS

Los scripts y el CDK usan el perfil **`albaydar`** de la AWS CLI, en la región **`eu-west-1`** (Irlanda), dentro de la cuenta AWS de la empresa. **En este repositorio no hay ni habrá ninguna clave de acceso.**

### Pedir el acceso

1. Pídeselo a quien administra la cuenta AWS de la empresa (hoy, Omar). Cada persona tiene **su propio usuario IAM**, con **MFA obligatorio** y solo los permisos que necesita. No se comparten usuarios ni claves.
2. La clave de acceso se descarga **una sola vez**, en un CSV desde la consola. En cuanto esté configurada (paso siguiente), **borra el CSV**. No lo guardes en el repositorio, en la carpeta del proyecto, en el correo ni en el chat.

### Configurar el perfil

```bash
aws configure --profile albaydar
#   AWS Access Key ID:     (la de tu CSV)
#   AWS Secret Access Key: (la de tu CSV)
#   Default region name:   eu-west-1
#   Default output format: json

# Comprobar que entra con tu usuario
aws sts get-caller-identity --profile albaydar
```

La clave queda en `~/.aws/credentials`, fuera del repositorio. Después, cada comando se lanza con `AWS_PROFILE=albaydar …` (ver «Publicar una versión»).

Para entrar en el servidor no hay SSH: se usa Session Manager. Hay que instalar el [plugin de Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) y lanzar `aws ssm start-session --target <id de la instancia>`. El id sale de las salidas del stack.

### Dónde está cada secreto

| Qué | Dónde |
|---|---|
| Tu clave de acceso a AWS | Solo en tu `~/.aws/credentials` |
| Secretos de la aplicación (JWT, base de datos, SMTP…) | SSM Parameter Store, `/albaydar/<entorno>/` (ver abajo). El servidor los lee con su rol |
| Contraseñas que se comparten entre personas (usuarios de la beta, cuentas del centro) | Gestor de contraseñas de la empresa |
| Despliegue desde GitHub Actions | Sin claves: rol OIDC del stack, que solo admite la rama `develop` de los dos repos. Los workflows aún no están creados |

### Reglas

- **Nunca** subas a git una clave, un CSV de claves, un `.env` real ni el valor de un parámetro de SSM. Aunque luego se borre, queda en el historial y hay que rotar la clave.
- Si una clave se filtra o se pierde el equipo: **desactívala** en IAM, crea otra y revisa CloudTrail. Avisa al administrador de la cuenta.
- Quien deja el proyecto pierde el acceso: se borra su usuario IAM. No hay que rotar nada más.
- Todo recurso creado a mano lleva las etiquetas de coste **`CLIENT=Albaydar`** y **`PROJECT_NAME=albaydar-gestion-academica`** (las del stack ya las llevan; ver `infra/README.md`).

## Scripts

| Script | Dónde se ejecuta | Qué hace |
|---|---|---|
| `crear-secretos.sh beta\|produccion` | Una vez, desde un equipo con la AWS CLI | Genera valores aleatorios (solo letras y cifras) para `JWT_ACCESS_SECRET`, `POSTGRES_PASSWORD` y `SEED_ADMIN_PASSWORD`, y los guarda como `SecureString`. No sobrescribe los que ya existen y no imprime ningún valor |
| `cargar-secretos.sh beta\|produccion [destino]` | En el servidor, antes de `docker compose up` | Vuelca los parámetros a `/opt/albaydar/.env` (permisos 600) con las credenciales del rol de la instancia, más `ENTORNO` y `AWS_REGION`. Si algo falla, no deja un `.env` a medias |
| `docker-compose.prod.yml` | En el servidor (`/opt/albaydar`) | API y PostgreSQL 16 para la EC2 de 1 GB (ver abajo) |

## Parámetros de `/albaydar/<entorno>/`

**Secretos** (`SecureString`):

| Parámetro | Origen |
|---|---|
| `JWT_ACCESS_SECRET` | `crear-secretos.sh` (64 caracteres) |
| `POSTGRES_PASSWORD` | `crear-secretos.sh` (32). El compose arma `DATABASE_URL` con ella |
| `SEED_ADMIN_PASSWORD` | `crear-secretos.sh` (20). Contraseña inicial de Dirección: se cambia tras el primer acceso |
| `CLOUDFRONT_ORIGIN_SECRET` | `crear-secretos.sh` (48), **como `String`**, porque el stack de CDK lo lee para CloudFront y CloudFormation no admite ahí un `SecureString`. CloudFront lo envía en la cabecera `X-Origin-Verify` y la API rechaza (403) lo que no lo traiga, salvo `/health` |
| `SMTP_USER`, `SMTP_PASS` | Credenciales SMTP de SES (usuario IAM de envío) |
| `SEED_DEMO_PASSWORD` | Solo si se siembra la demo (`SEED_DEMO=true`). Al menos 12 caracteres |

**Configuración** (`String`):

| Parámetro | Ejemplo |
|---|---|
| `PUBLIC_APP_URL` | `https://dxxxx.cloudfront.net` (los enlaces de los correos) |
| `CORS_ORIGINS` | La misma URL |
| `S3_BUCKET` | `albaydar-beta-uploads-<cuenta>` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | `email-smtp.eu-west-1.amazonaws.com`, `587`, `false` |
| `MAIL_FROM` | `Centro Educativo Albaydar <dirección verificada en SES>` |
| `MAIL_SECRETARIA`, `MAIL_ADMINISTRACION`, `MAIL_REPLY_TO` | Correos del centro |
| `MAIL_DESVIO` | **Obligatorio en beta**: todos los correos van a esta dirección (verificada en SES mientras esté en sandbox) |
| `SEED_ADMIN_EMAIL` | Correo del usuario de Dirección inicial |
| `MAIL_MAX_POR_SEGUNDO`, `MAIL_MAX_POR_DIA` | Ritmo de la cola. Con SES en sandbox, `1` y `200`; cuando salga del sandbox, los de la cuenta. Lo que no cabe espera en la cola; las notificaciones masivas van detrás de los correos del flujo y no gastan el último 20 % del cupo diario |

**Fijos en el `docker-compose` del servidor** (no van en SSM): `ENTORNO`, `NODE_ENV=production`, `STORAGE=s3`, `TRUST_PROXY=true`, `COOKIE_SECURE=true` y `AWS_REGION`.

## Lo que la API comprueba al arrancar en un servidor

Con `ENTORNO=beta` o `produccion`, la API **no arranca** (y dice por qué) si:
- el `JWT_ACCESS_SECRET` es el de ejemplo del Docker local, o la contraseña de la base de datos tiene menos de 16 caracteres;
- falta `COOKIE_SECURE` o `TRUST_PROXY`, o el `CLOUDFRONT_ORIGIN_SECRET` (al menos 32 caracteres);
- el correo apunta a Mailpit, los ficheros no van a S3 o `PUBLIC_APP_URL` no es https;
- en beta, falta `MAIL_DESVIO`.

Y la semilla no crea ningún usuario con las contraseñas de ejemplo del repositorio (`CambiaEsto-2026!`, `Albaydar-2026`).

## El compose del servidor (`docker-compose.prod.yml`)

```bash
cd /opt/albaydar
./cargar-secretos.sh beta
docker compose -f docker-compose.prod.yml up -d
```

- **Sin Mailpit ni proxy:** CloudFront termina el HTTPS y reenvía `/api/*` al puerto 80. El grupo de seguridad solo admite el tráfico de CloudFront.
- **PostgreSQL 16:**
  - afinado para poca memoria: 30 conexiones, `shared_buffers` de 64 MB y `work_mem` de 4 MB, en hora de Madrid;
  - datos en `/data/postgres`, el volumen EBS de datos con snapshots;
  - **sin puertos publicados**.
- **API:**
  - imagen `albaydar-api:actual`, que se carga con `docker load` (en el servidor no se construye);
  - arranca como **`node`** (sin root);
  - sistema de ficheros de **solo lectura** (solo se escribe en `/tmp`), con los ficheros en S3 mediante el rol de la instancia.
- **Memoria:** PostgreSQL hasta 320 MB y la API hasta 384 MB (Node con un heap de 256 MB). En reposo usan unos 50 MB cada uno.
- **Logs:** rotación de 3 × 10 MB por contenedor.
- Sin `ENTORNO` o sin `POSTGRES_PASSWORD` el compose no arranca. La API comprueba el resto al arrancar (sección anterior).

Ensayado en local el 23/11/2026 (Mac ARM64, como la EC2 t4g), con una configuración de beta falsa y un S3 de prueba.

## Publicar una versión

```bash
# API (desde la raíz del repo de la API): imagen ARM64 → S3 «releases» → la EC2 la instala por Session Manager
AWS_PROFILE=albaydar deploy/publicar-api.sh beta

# Front (desde la raíz del repo del front): ng build → S3 «front» → invalidación de CloudFront
AWS_PROFILE=albaydar deploy/publicar-front.sh beta
```

- **`publicar-api.sh`:**
  - construye la imagen con la versión del commit (con `-localHHMMSS` si hay cambios sin guardar);
  - sube la imagen, el compose y los scripts a `releases/api/<versión>/`;
  - manda a la EC2 que ejecute `instalar-en-servidor.sh` y espera el resultado.
- **`instalar-en-servidor.sh`** (lo ejecuta la EC2):
  - carga la imagen como `albaydar-api:actual` y deja la anterior como `:anterior`;
  - vuelca los secretos de SSM y hace `docker compose up -d`;
  - si `/health` no responde en unos 90 s, **vuelve a la versión anterior** y termina con error.
- **El bucket, la distribución y el servidor** salen de las salidas del stack `Albaydar-<entorno>`. Para consultarlas: `aws cloudformation describe-stacks --stack-name Albaydar-beta`.
