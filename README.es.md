# tasaK

[English](README.md) · **Español**

Tasa de cambio de una moneda local a partir de órdenes completadas en uno o varios nodos Mostro.
Sirve para cualquier nodo y moneda; el ejemplo de configuración es Kmbalache 🇨🇺 (CUP).

## Por qué tasaK

Muchas tasas de referencia se calculan a partir de **anuncios o intenciones** de compra y venta: lo que
alguien dice que pagaría, no lo que realmente se pagó. tasaK parte de lo contrario:

- **Solo órdenes completadas.** La tasa es el precio ponderado por volumen de las operaciones que de verdad
  se ejecutaron en las 24 horas hasta la última, no de ofertas publicadas.
- **Verificable por cualquiera.** Cada orden es un evento firmado por el nodo Mostro y publicado en Nostr.
  La página comprueba las firmas, y cualquier persona puede leer los mismos eventos de los relays y
  recalcular la misma tasa. Al hacer clic en una orden se ve su evento original.
- **Precio, volumen y órdenes a la vista.** Además de la tasa se ven el volumen negociado, cada orden
  ejecutada, el libro de órdenes con las órdenes abiertas y la referencia del mercado para comparar.
- **Con o sin servidor.** El servidor del sitio (opcional) la hace más rápida y guarda el historial que
  los relays borran, pero lo que manda se comprueba igual, y la página funciona sin él.
- **De cualquier nodo.** Cualquier comunidad puede apuntarla a su propio nodo Mostro y su moneda.

## Paso a paso en un servidor

Tu propio tasaK con su archivo y la Tasa K firmada, en un servidor Linux con Docker, la imagen publicada
y Caddy para HTTPS. Necesitas:

- un servidor (VPS) con Debian o Ubuntu, amd64 o arm64, con los puertos 80 y 443 abiertos; basta uno pequeño;
- un dominio o subdominio cuyo DNS administres;
- la clave pública y los relays del nodo Mostro (y, para recuperar su historial, una copia de su base de
  datos: solo la tiene el operador del nodo).

Las órdenes se ejecutan en el servidor como root, salvo que digan otra cosa. `tasa.ejemplo.org` es tu
dominio y `X.Y.Z` la última [versión publicada](https://github.com/Forte11Cuba/tasak/releases).

**1. Apunta el dominio al servidor.** En tu proveedor de DNS, añade un registro `A` con la IPv4 del
servidor (host `@` para el dominio sin subdominio). Añade `AAAA` solo si el servidor tiene IPv6 que
funcione: Let's Encrypt la usa si existe. Borra los registros de aparcamiento o redirección del
registrador para ese nombre. Cada par de líneas debe dar la misma IP (la primera columna de
`getent`):

```sh
getent ahostsv4 tasa.ejemplo.org | head -1; curl -4 ifconfig.me; echo   # el registro A
getent ahostsv6 tasa.ejemplo.org | head -1; curl -6 ifconfig.me; echo   # el AAAA, si lo añadiste
```

Si tus usuarios están en un país donde hay servicios bloqueados, comprueba desde allí que abren el
dominio y la IP del servidor: el bloqueo puede ser del proveedor del servidor, no del dominio.

**2. Instala Docker y git** (Docker Compose 2.24 o más reciente, el que instala el script oficial):

```sh
apt update && apt install -y git curl sqlite3      # sqlite3, para las copias de seguridad
curl -fsSL https://get.docker.com | sh
docker compose version
```

**3. Descarga tasaK y usa la imagen publicada.** Tus cambios van en `docker-compose.override.yml`, que
Docker Compose combina con `docker-compose.yml`: los archivos del repositorio no se tocan y actualizar es
cambiar la versión.

```sh
git clone --branch vX.Y.Z https://github.com/Forte11Cuba/tasak.git && cd tasak
cat > docker-compose.override.yml <<'EOF'
services:
  tasak:
    image: ghcr.io/forte11cuba/tasak:X.Y.Z   # la misma versión que el clon
    build: !reset null                       # no compilar: usar la imagen publicada
  caddy:
    environment:
      DOMAIN: tasa.ejemplo.org
EOF
docker compose pull tasak
```

**4. Configura tu nodo.** `cp .env.example .env` y edítalo: `MOSTRO_PUBKEYS`, `OTHER_MOSTRO_PUBKEYS`, `RELAYS`, `FIAT`,
`HIDDEN_PAYMENT_METHODS`, tu comunidad… (ver las [variables](#docker)). Deja vacíos
`ARCHIVE_DIR`, `LISTEN` y `SIGNING_KEY_FILE`: los pone Docker. La imagen lleva el `web/` del repositorio;
para tu propio logo, pon el archivo junto a `docker-compose.yml`, móntalo bajo `tasak:` en el override y
pon `LOGO=mi-logo.svg`:

```yaml
    volumes:
      - ./mi-logo.svg:/app/web/mi-logo.svg:ro
```

**5. Crea la clave de firma** (para publicar la Tasa K firmada; sin ella, el sitio y el archivo funcionan
igual). Se genera en el servidor y solo para esto (ni la clave del nodo ni una personal):

```sh
mkdir -m 700 secrets
docker compose run --rm --no-deps --user root -v "$PWD/secrets:/secrets" tasak keygen /secrets/nsec
docker compose run --rm --no-deps --user root -v "$PWD/secrets:/secrets" --entrypoint chown tasak 10001:10001 /secrets/nsec
```

Muestra la npub de la clave: es lo que se comparte. La nsec nunca va a un chat ni al repositorio. Después
dásela a `tasak` en el override, que queda así:

```yaml
services:
  tasak:
    image: ghcr.io/forte11cuba/tasak:X.Y.Z
    build: !reset null
    environment:
      SIGNING_KEY_FILE: /run/secrets/tasak-key
    secrets:
      - tasak-key
  caddy:
    environment:
      DOMAIN: tasa.ejemplo.org

secrets:
  tasak-key:
    file: ./secrets/nsec
```

Guarda una copia de `secrets/nsec` fuera del servidor, en un sitio cifrado (desde tu ordenador, `scp
root@SERVIDOR:tasak/secrets/nsec .`): sin ella, una clave nueva es una npub nueva.

**6. Importa el historial del nodo** (opcional, solo para el operador del nodo; antes del primer
arranque). Los relays solo guardan unos 15 días; la base de datos de Mostro lo tiene todo (ver
[Archivo](#archivo)). En la máquina del nodo, haz una copia y mándala directamente al servidor (tiene
datos privados: ni por git ni por un chat):

```sh
sqlite3 /ruta/a/mostro.db ".backup /tmp/mostro-copia.db"
scp /tmp/mostro-copia.db root@SERVIDOR:/root/mostro-copia.db
```

En el servidor, impórtala y borra la copia:

```sh
docker compose run --rm -v /root/mostro-copia.db:/import/mostro.db:ro tasak import-mostro /import/mostro.db
rm /root/mostro-copia.db
```

**7. Arranca.** Si el proveedor tiene un cortafuegos en su panel, abre los puertos 80 y 443 (TCP).

```sh
docker compose --profile https up -d
docker compose logs tasak | grep npub                       # signing the Tasa K as npub1…
docker compose logs caddy | grep "certificate obtained"     # el certificado HTTPS
```

**8. Comprueba.** Abre `https://tasa.ejemplo.org`. `https://tasa.ejemplo.org/api/tasa.json` da la Tasa K
y, en `event`, el id del evento firmado, publicado cada 5 minutos en los relays del `.env`: búscalo en
`https://nostrinspect.com/e/` seguido de ese id: debe firmarlo tu npub.

**9. Copias de seguridad** del archivo (es el historial que los relays olvidan) y de la clave. `.backup`
es seguro con `tasak` en marcha; copiar el archivo no. El volumen se llama `tasak_tasak-data` con el
repositorio en una carpeta llamada `tasak`:

```sh
sqlite3 "$(docker volume inspect -f '{{.Mountpoint}}' tasak_tasak-data)/tasak.sqlite" ".backup /root/tasak-copia.sqlite"
```

Llévala fuera del servidor, por ejemplo cada día con cron.

**10. En el día a día.** Tras cambiar el `.env`: `docker compose restart tasak`. Registro: `docker
compose logs -f tasak`. Para actualizar a una versión nueva:

```sh
git fetch --tags && git checkout vX.Y.Z          # la nueva
# cambia la versión en docker-compose.override.yml (image:)
docker compose pull tasak && docker compose --profile https up -d
```

## Configurar

Requisitos: Rust (`cargo`), para compilar `tasak`, el programa que lee el `.env`, genera
`web/config.js`, copia `shared/` en `web/shared/` y sirve el sitio.

```sh
cp .env.example .env            # pon tu nodo, relays, moneda y comunidad (el ejemplo es Kmbalache)
cargo install --path server --locked   # compila tasak y lo instala en ~/.cargo/bin (en el PATH con rustup)
tasak                           # desde la carpeta del repositorio (o --root CARPETA): genera y
                                # sirve web/ en http://localhost:8765/ (LISTEN para cambiarlo)
tasak build                     # solo genera web/config.js, web/favicon.svg y web/shared/
```

Vuelve a ejecutar `cargo install` tras actualizar el repositorio. Sin instalarlo, `cargo build --release
--manifest-path server/Cargo.toml` deja el programa en `server/target/release/tasak`.

Sin Rust: cada [versión publicada](https://github.com/Forte11Cuba/tasak/releases) trae `tasak` compilado
para Linux (x86_64 y aarch64, estático: funciona en cualquier distribución) junto con `web/`, `shared/`,
`.env.example` y `tasak.service`, y un archivo `SHA256SUMS` para comprobarlos:

```sh
tar xzf tasak-X.Y.Z-x86_64-linux.tar.gz   # tras sha256sum -c --ignore-missing SHA256SUMS
cd tasak-X.Y.Z-x86_64-linux
cp .env.example .env && ./tasak           # la carpeta es la del repositorio: no hace falta --root
```

El sitio necesita un servidor web, también para probarlo en local: abierto como archivo (`file://`) los
navegadores no cargan sus módulos ES y la página muestra un aviso en su lugar. `tasak` genera los
archivos al arrancar: vuelve a ejecutarlo tras cambiar `.env` o `shared/`. Dos formas de publicarlo:

- **Con el servidor de tasaK:** con Docker (ver [Docker](#docker) y el [paso a paso](#paso-a-paso-en-un-servidor)) o deja `tasak` en marcha y pon delante un servidor web con HTTPS (nginx,
  Caddy…), con la compresión activada (gzip o zstd: los snapshots son JSON). Solo sirve archivos (GET y HEAD, nada que reciba datos) y escucha por defecto en
  `127.0.0.1:8765` (`LISTEN`). También archiva los eventos del nodo (ver [Archivo](#archivo)) y
  publica la Tasa K (ver [Tasa publicada](#tasa-publicada)).
- **Como sitio estático:** ejecuta `tasak build` y publica la carpeta `web/`, que contiene todo lo que
  necesita el sitio, con cualquier servidor web o alojamiento estático. En GitHub Pages, publica `web/`
  con un flujo de GitHub Actions que compile `tasak` y ejecute antes `tasak build`: Pages solo publica
  la raíz o `/docs` de una rama, y `web/config.js` no está en el repositorio.

### Docker

La imagen lleva `tasak`, `web/` y `shared/`; solo hacen falta Docker y tu `.env`:

```sh
cp .env.example .env                  # tu nodo, relays, moneda y comunidad
docker compose up -d --build          # sirve el sitio en http://127.0.0.1:8765/ y archiva
DOMAIN=tasa.ejemplo.org docker compose --profile https up -d --build   # lo mismo, con Caddy y HTTPS
docker compose logs -f tasak
```

- El `.env` se monta de solo lectura y `tasak` lo lee como sin Docker (`docker compose restart tasak`
  tras cambiarlo). Dentro del contenedor `LISTEN` es `0.0.0.0:8765`, publicado solo en el `127.0.0.1`
  de la máquina: lo que da a internet es el proxy con HTTPS.
- El archivo vive en el volumen `tasak-data` (`/data`): consérvalo, es el historial que los relays olvidan.
- `--profile https` añade Caddy (`Caddyfile`), con certificado automático para `DOMAIN` (que debe
  apuntar a la máquina; puertos 80 y 443) y compresión (`encode zstd gzip`). Sin `DOMAIN`,
  `https://localhost`. Con tu propio proxy, no lo uses, apúntalo a `127.0.0.1:8765` y activa su
  compresión (gzip o zstd): `tasak` no comprime, y 7 días del snapshot de una plataforma con mucha
  actividad son ~1 MB comprimidos en vez de 4,4 MB.
- Los archivos del logo o del icono (`LOGO`, `FAVICON`) van en `web/` antes de construir la imagen.
- Tras actualizar el repositorio: `docker compose up -d --build`.
- Sin compilar: cada versión publica también la imagen, `ghcr.io/forte11cuba/tasak:X.Y.Z` (y `:latest`),
  para amd64 y arm64. Úsala desde un `docker-compose.override.yml`, como en el
  [paso a paso](#paso-a-paso-en-un-servidor). Lleva el `web/` del repositorio: monta tus propios archivos
  de logo en `/app/web/`.

Para importar el historial del nodo, monta la copia de la base de datos de Mostro de solo lectura (ver
[Archivo](#archivo)):

```sh
sqlite3 /ruta/a/mostro.db ".backup /tmp/mostro-copia.db"
docker compose run --rm -v /tmp/mostro-copia.db:/import/mostro.db:ro tasak import-mostro /import/mostro.db
```

Para publicar la Tasa K firmada, crea la clave en una carpeta `secrets/` fuera de `web/` (como root
dentro del contenedor, y luego dásela a su usuario, uid 10001) y descomenta `SIGNING_KEY_FILE` y las
líneas de `secrets` en `docker-compose.yml` (o añádelas al override, como en el
[paso a paso](#paso-a-paso-en-un-servidor)):

```sh
mkdir -p secrets
docker compose run --rm --no-deps --user root -v "$PWD/secrets:/secrets" tasak keygen /secrets/nsec
docker compose run --rm --no-deps --user root -v "$PWD/secrets:/secrets" --entrypoint chown tasak 10001:10001 /secrets/nsec
```

Guarda una copia de ese archivo (`sudo cp secrets/nsec …`): sin ella, una clave nueva es una npub nueva.

Variables de `.env` (en inglés, para que sirvan a cualquier operador de nodo). Las listas van separadas por coma
en una línea, o una por línea entre comillas dobles, donde `#` empieza un comentario (un nombre, o `#` delante
para dejar un elemento fuera):

```sh
OTHER_MOSTRO_PUBKEYS="
  npub1…   # un nodo
# npub1…   # uno que se deja fuera
"
```


| Variable | Qué es |
|---|---|
| `SITE_NAME` | Nombre del sitio: logo, pestaña e icono (por defecto `tasaK`; si termina en mayúsculas, esa parte va resaltada) |
| `RATE_NAME` | Nombre de la tasa en toda la página (por defecto `Tasa K`) |
| `LOGO` | Logo del sitio: archivo en `web/`, junto a `index.html` (svg, png, jpg, webp), o enlace https. Vacío = el nombre en texto |
| `LOGO_LIGHT` | Logo para el tema claro (opcional; si falta, se usa `LOGO`) |
| `FAVICON` | Icono de la pestaña del navegador: un archivo en `web/` (svg, png o ico), no un enlace, y que no se llame `favicon.svg` (es el generado). Vacío = lo genera `tasak`: las mayúsculas del final de `SITE_NAME` (o su primera letra) |
| `THEME` | Tema por defecto, `light` o `dark` (vacío = el del sistema). Cada visitante puede cambiarlo con ☀ / ☾ |
| `LANGUAGE` | Idioma por defecto, `es` o `en` (vacío = el del navegador). Cada visitante puede cambiarlo con ES · EN |
| `MOSTRO_PUBKEYS` | Nodos a visualizar, en hex o npub, separados por coma (obligatorio): los del sitio, archivados y parte de su Tasa K |
| `OTHER_MOSTRO_PUBKEYS` | Otros nodos que los visitantes pueden elegir en el selector de nodos, en este orden, en hex o npub (opcional): no cuentan en la Tasa K del sitio. El servidor archiva sus órdenes y su información (no sus precios) y escribe un snapshot de cada uno (ver `GUEST_SNAPSHOT_DAYS`); sin él se leen en vivo de los relays. Una clave de esta lista no puede estar en `PLATFORMS` ni en `OTHER_PLATFORMS`; una que también está en `MOSTRO_PUBKEYS` es un nodo del sitio. El ejemplo trae los demás nodos de confianza de la app de Mostro |
| `PLATFORMS` | Otras plataformas P2P cuyas órdenes y operaciones archiva el servidor (opcional): una por línea, un nombre que eliges y sus claves, `nombre: npub1…, npub1…`. Archiva sus eventos kind 38383 (bitcoin, NIP-69) y 35353 (otros activos, propuesto en [nostr-protocol/nips#2541](https://github.com/nostr-protocol/nips/pull/2541)) y las peticiones de borrado de esas operaciones. No cuentan en la Tasa K: el selector de nodos ofrece cada una con su propia tasa (ver [Otras plataformas](#otras-plataformas)) |
| `OTHER_PLATFORMS` | Otras plataformas P2P que se leen en vivo de los relays (opcional): mismo formato que `PLATFORMS`, sin archivarlas, y su página no pide a los relays más de `PLATFORM_SNAPSHOT_DAYS` días. Cada nombre y cada clave, una sola vez entre las dos listas. El selector de nodos las ofrece como las de `PLATFORMS` |
| `PLATFORM_HIDDEN_PAYMENT_METHODS` | Métodos de pago que nunca se eligen por defecto en la página de cada plataforma, cuya tasa es de un método a la vez (opcional): una por línea, el nombre de la plataforma como en `PLATFORMS` u `OTHER_PLATFORMS` y sus métodos tal como los publica, `nombre: método, método`. Los visitantes pueden elegirlos igualmente; `Pruebas` nunca es el de por defecto. Los métodos que no publica se ignoran; un nombre que no es una plataforma es un error |
| `PLATFORM_SNAPSHOT_DAYS` | Días de operaciones del snapshot que el servidor escribe para cada clave de `PLATFORMS` (`/api/platforms/<pubkey>.json`, ver [Tasa publicada](#tasa-publicada)), un número entero desde 1 (por defecto 7; otro valor es un error al arrancar). Sin snapshot (`OTHER_PLATFORMS`, sitio estático, `ARCHIVE=false`) la página de una plataforma no pide a los relays más de esos días. Limita lo que se sirve, no lo que se archiva: subirlo tiene efecto enseguida |
| `GUEST_SNAPSHOT_DAYS` | Días de órdenes completadas del snapshot que el servidor escribe para cada nodo de `OTHER_MOSTRO_PUBKEYS` (`/api/nodes/<pubkey>.json`, ver [Tasa publicada](#tasa-publicada)), un número entero desde 1 (por defecto 30, más de lo que guardan los relays; otro valor es un error al arrancar). Solo lo lee el servidor. Limita lo que se sirve, no lo que se archiva |
| `RELAYS` | Relays a los que conectarse, separados por coma (obligatorio; `wss://`) |
| `FIAT` | Moneda que se muestra al abrir (vacío = la más usada en el nodo) |
| `TIMEZONE` | Ya no se usa: fechas y velas van en la zona horaria de cada visitante (ver [Tasa K](#tasa-k)). Si un `.env` antiguo aún la tiene, `tasak` avisa al arrancar; quítala |
| `HIDDEN_PAYMENT_METHODS` | Métodos de pago que no cuentan por defecto, separados por coma (por defecto `Pruebas,Otros`) |
| `COMMUNITY`, `COMMUNITY_URL` | Comunidad que opera el nodo (opcional) |
| `SOCIAL_LINKS` | Enlaces a sus redes, separados por coma (opcional; Telegram, X, YouTube, GitHub y Nostr se reconocen solos) |
| `ARCHIVE_DIR` | Carpeta de la base de datos del archivo (opcional; por defecto `data/`, relativa a la carpeta del repositorio; ver [Archivo](#archivo)) |
| `ARCHIVE` | `false` sirve el sitio sin archivar (opcional; por defecto `true`) |
| `LISTEN` | Dirección en la que escucha `tasak`, el servidor de tasaK (opcional; por defecto `127.0.0.1:8765`) |
| `SIGNING_KEY_FILE` | Archivo con la clave que firma la Tasa K publicada (opcional; ver [Tasa publicada](#tasa-publicada)) |
| `RATE_DECIMALS` | Decimales de la tasa publicada, de 0 a 8 (opcional; por defecto `2`) |

Los métodos de pago de cada moneda salen de la lista de la app de Mostro; lo que no está en ella se
agrupa como «Otros». En `HIDDEN_PAYMENT_METHODS` conviene añadir los que en tu mercado se negocian a
otra tasa o se usan por error (en el ejemplo de Cuba, «Saldo móvil» y «Tarjeta Clásica»), con su nombre
completo, como en la lista de la app.

La información del nodo (nombre, descripción, web, comisión, montos, versión, nodo Lightning, relays) se lee de sus propios eventos Nostr (kind 0, 38385 y 10002). Está en su propia página, `node.html`, a la que se llega con la ⓘ junto al selector de nodos (conserva los parámetros de la URL). La comunidad y las redes solo se muestran con los nodos del `.env`.

El selector de nodos, un bloque propio antes de la Tasa K en la cabecera («NODO», con ⓘ para su información), muestra los nodos
del `.env`, después los de `OTHER_MOSTRO_PUBKEYS`, y tiene un campo para pegar la npub de cualquier nodo. Con
varios nodos en el `.env`, sus filas son un filtro (ver «Tu selección»); las demás abren la página de ese
nodo, que es lo mismo que sobrescribir el `.env` desde la URL, algo que cualquier visitante puede hacer sin
desplegar nada:

```
index.html?mostro=npub1…,npub1…&relays=wss://relay.mostro.network,wss://nos.lol&fiat=VES&lang=en
```

Si la URL cambia el nodo y no lleva `fiat`, la moneda del `.env` no se aplica: la página elige la más usada en ese nodo.
Tampoco el snapshot del servidor ni su Tasa K firmada, que son de los nodos del `.env`: un nodo de
`OTHER_MOSTRO_PUBKEYS` se carga primero de su propio snapshot (`/api/nodes/<pubkey>.json`, sus órdenes
completadas de los últimos `GUEST_SNAPSHOT_DAYS` días, verificadas de las más nuevas a las más antiguas
mientras el estado dice «verificando…»), y los relays añaden sus órdenes abiertas y lo nuevo; cualquier otro
nodo se lee solo de los relays, con todo el historial que guarden. Ni `HIDDEN_PAYMENT_METHODS`, las reglas del sitio para su propio
mercado: su Tasa K cuenta todos los métodos de pago salvo las órdenes de prueba, calculada en el navegador.

## Tasa K

Precio ponderado por volumen de las órdenes completadas en las 24 horas que terminan en la última orden
completada:

```
Tasa K = Σ(precio × monto) ÷ Σ monto
```

Ejemplo (en CUP): 3 órdenes a 785 USD/CUP que suman 3000 CUP y una a 750 de 5000 CUP →
(785×3000 + 750×5000) ÷ 8000 = **763,13**.

Así la Tasa K de la cabecera solo cambia cuando se completa una orden nueva: no se mueve sola con el paso
del tiempo (con una ventana que terminara «ahora», una orden antigua al salir de ella movería la tasa a
cualquier hora), y cada valor es «la Tasa K tras tal orden». Si la última orden es de hace más de 24
horas, la cabecera dice de cuándo es. Los puntos «Ponderado» de la gráfica por periodo son otra cosa: ver
más abajo.

### Qué mide

El precio al que de verdad se cambia la moneda en operaciones con bitcoin. En USD/moneda es una tasa
implícita: moneda pagada por cada BTC dividida por el BTC/USD. No es el precio del dólar en efectivo ni en
transferencias: si comprar o vender bitcoin con la moneda lleva un sobreprecio propio, también está en la
Tasa K. BTC/moneda y sat/moneda no pasan por el dólar.

Casi todas las órdenes son a precio de mercado: el nodo fija los sats con su precio de referencia y la
prima de la orden, así que su precio es aproximadamente `referencia ÷ (1 − prima)`. Por eso la Tasa K
sigue a esa referencia, y lo que se separa de ella (el porcentaje bajo la referencia en la cabecera) son sobre todo las primas
con las que se opera. Las órdenes a precio fijo no dependen de ella.

### Qué órdenes cuentan

La Tasa K sigue siempre las mismas reglas, para que todos los visitantes vean la misma cifra:

- **Cuentan** las órdenes completadas (`success`) en las 24 horas hasta la última, en la moneda elegida, de los
  nodos del `.env`: firmadas por el nodo (comprobadas en el navegador) o, cuando su evento ya no está en
  los relays, de la base de datos del nodo (`tasak import-mostro`), sin firma y marcadas con ◌, confiando
  en quien publica el sitio.
- **No cuentan** las que no llegaron a completarse (abiertas, tomadas, canceladas, caducadas, en
  disputa); las de un método de pago de `HIDDEN_PAYMENT_METHODS` (con «Otros», texto que no está en la
  lista de la app de Mostro, y «Pruebas», órdenes de prueba: «prueba», «test», «no tomar»); ni las que no
  tienen un monto en moneda y en sats mayor que cero.
- No se descarta ningún precio por atípico, y cuentan tanto las órdenes a precio de mercado como las de
  precio fijo.

Los visitantes pueden elegir otros métodos de pago o nodos: la gráfica y las tablas siguen su elección, y
**Tu selección** muestra su precio ponderado de las 24 horas hasta su última orden junto a los filtros. La Tasa K de la
cabecera no cambia.

### La referencia del nodo

Desde Mostro 0.19 cada nodo elige sus fuentes de precio (Yadio, CoinGecko, Blockchain.com, currency-api,
fuentes del mercado local u otros nodos por Nostr), las combina y publica el resultado, firmado, en su evento
`mostro-rates`, con las fuentes en la etiqueta `source`; con ese mismo valor calcula las órdenes a
mercado. La cabecera dice «Referencia Yadio» si el nodo usa solo Yadio y «Referencia del nodo» si no, con
las fuentes al pasar el ratón; con varios nodos, es la más reciente de los que tienen órdenes en la moneda
elegida (todos publican todas las monedas, cada uno con su propia referencia). En el libro de órdenes cada
orden a mercado se calcula con los precios de su propio nodo, que este sigue usando hasta 30 minutos si no
puede actualizarlos; sin ellos, el precio se
estima con la API de Yadio y lleva «≈», y si tampoco hay, la orden aparece sin precio («—»).

Las compras y las ventas de BTC se cierran a precios distintos, porque cada lado pone su prima; la Tasa K
las pondera todas juntas. Solo como información, sin cambiar la tasa, al pasar el ratón sobre la Tasa K y
en la FAQ se ven el precio ponderado de las compras y el de las ventas de la ventana de la Tasa K, y cuántas
órdenes fueron a precio de mercado (con su prima media) o a precio fijo. Mercado o fijo sale de la versión
`pending` de la orden o, sin ella, de una prima distinta de 0 (Mostro no admite prima con precio fijo); las
órdenes con prima 0 de las que no se vio la versión `pending` cuentan como «sin saber».

La gráfica tiene tres modos en el tiempo, y una cuarta pestaña con el libro de órdenes ahora:

- **Precio**: un punto por orden ejecutada, o por periodo (1h, 4h, 1D, 1W, 1M, 1Y) con el precio ponderado del periodo.
- **Velas**: apertura, máximo, mínimo y cierre de cada periodo.
- **Ponderado**: en cada punto, el precio ponderado por volumen de las 24 horas anteriores, `Σ(precio × monto) ÷ Σ monto`. Con un punto por orden, las 24 horas hasta esa orden: la Tasa K tras ella. Por periodo, las 24 horas hasta el cierre del periodo (o hasta ahora, en el actual): ese sí se mueve con el tiempo, y difiere de la Tasa K cuando el periodo cerró sin órdenes.
- **Profundidad**: las órdenes abiertas del libro de órdenes, con los mismos filtros: el precio en el eje horizontal y el monto acumulado en moneda en el vertical, los compradores (verde) sumando desde el mejor precio hacia abajo y los vendedores (rojo) hacia arriba, con una línea en la Tasa K. Donde se solapan, el libro está cruzado. Una orden con rango cuenta por su máximo, como la barra de fondo del libro. Se abre a ±20 % alrededor de la Tasa K (más ancha si los mejores precios quedan más lejos); solo se dibujan las órdenes entre la mitad y el doble de la tasa, y las de fuera, o sin precio (a mercado sin precios del nodo ni de Yadio; en una plataforma, las que llevan prima), quedan fuera y se cuentan en la leyenda. Al pasar el ratón se ve el monto de cada lado hasta ese precio, y un clic abre el evento firmado de la orden de ese escalón.

Los precios se escriben como pares de divisas, base/cotización, como en los mercados: USD/CUP, BTC/CUP o
sat/CUP (cuántos CUP cuesta un USD, un BTC o un sat) y, en una plataforma, el del activo (QUSD/CUP). La
cabecera muestra los volúmenes desde un millón en forma compacta (1,74 M CUP), exactos al pasar el ratón.

**BTC/USD**, en cualquier moneda salvo USD (donde es el propio BTC/USD): cuántos USD cuesta un BTC
pagando en esa moneda. Cada precio en CUP por BTC se divide por la Tasa K en USD/CUP vigente en el
momento de la orden (la de las 24 horas que terminan en la última orden oficial hasta entonces; en el
libro de órdenes, la actual), así que lo que una orden se aleja del BTC/USD de mercado es lo que se aleja
de la Tasa K. Se aplica a la gráfica, las órdenes ejecutadas, el libro de órdenes y «Profundidad»; la
cabecera sigue en USD/CUP con la Tasa K oficial (en BTC/USD sería, por construcción, más o menos el
BTC/USD de mercado). Una orden anterior a la primera orden oficial no tiene tasa con la que convertirse:
aparece en las órdenes ejecutadas con precio «—» y queda fuera de la gráfica.

Las fechas y horas van en la zona horaria de cada visitante, la de su navegador; la esquina de la gráfica,
bajo el eje de precios, dice su desfase con UTC (UTC−5), y su nombre al pasar el ratón. Los periodos de la
gráfica también siguen ese calendario (un día de 1D empieza a la medianoche del visitante), así que dos
visitantes en países distintos pueden ver velas diarias distintas. La Tasa K es la misma para todos: no
depende de ningún calendario.

El volumen va en la parte baja de la gráfica y, al pasar el ratón, la leyenda de arriba muestra los valores de ese punto; un clic en una orden abre su evento firmado, y «+N» muestra todos sus métodos de pago. El menú «Vista» muestra u oculta la leyenda y el par de fondo de la gráfica. La gráfica se puede ampliar y desplazar (el zoom se mantiene aunque lleguen órdenes nuevas; doble clic para volver a verlo todo) y expandir a pantalla completa. El filtro por método de pago es el menú «Método de pago», junto a la moneda: vale para la gráfica, las tablas y el libro de órdenes.

Los métodos de `HIDDEN_PAYMENT_METHODS` quedan fuera por defecto; se pueden activar desde el menú.

### Otras plataformas

`PLATFORMS` y `OTHER_PLATFORMS` añaden otras plataformas P2P que publican en Nostr sus órdenes y
operaciones de activos que no son bitcoin (saldos propios, monedas estables…) contra monedas locales: kind
35353, propuesto en [nostr-protocol/nips#2541](https://github.com/nostr-protocol/nips/pull/2541). La
cabecera tiene entonces un selector «Plataforma» (Mostro y cada plataforma, con el nombre del `.env`) junto
al selector de nodo, que solo lista los nodos o cuentas de la plataforma elegida: en una plataforma, sus
claves, con el nombre de su perfil o el dominio de su NIP-05, y nada si tiene una sola. Los dos conservan su
ancho, para que la cabecera no se mueva al cambiar de plataforma. Cada plataforma abre su propia página
(`?platform=nombre`, y `&key=npub…` para una clave que no sea la primera).

Esa página funciona como la de un nodo, con estas diferencias:

- **La tasa** es por plataforma, activo, moneda y método de pago, sin mezclarlos, con la misma fórmula y ventana que la
  Tasa K (las 24 horas que terminan en la última operación), pero solo con **operaciones**, cada ejecución
  de una orden: precio = `fa ÷ amt`, nunca el `price` ni la `premium` de la orden. El activo se identifica
  como dice el NIP: los tokens por capa, red y contrato; los activos nativos por capa, red y ticker; los
  saldos en la propia plataforma (`layer = internal`) por la clave de la plataforma, la red y el ticker.
- **Fuera**: las operaciones retiradas con una petición de borrado NIP-09 y los eventos que no siguen el
  NIP (se cuentan en el tooltip del estado de la conexión). También se comprueban las órdenes abiertas; las
  demás versiones de una orden solo las reemplazan. Las órdenes de la propia plataforma (`maker =
  platform`) cuentan como las demás; la ventana del evento lo indica.
- **Un método de pago a la vez**, como la moneda y el activo: cada método es un mercado con su propio
  precio (una transferencia bancaria y un saldo móvil pueden ir a precios muy distintos), así que promediar
  dos los mezclaría. La página muestra el método con más operaciones; el visitante elige otro
  en el selector de método, junto a la moneda y el activo. Los métodos son cada valor de `pm` tal como lo publica la plataforma, no la lista de
  la app de Mostro; las órdenes de prueba se detectan por el texto, como en Mostro.
  `PLATFORM_HIDDEN_PAYMENT_METHODS` fija los que nunca se muestran por defecto.
- **El libro de órdenes** muestra solo las disponibles: `pending`, sin `expires_at` ni `expiration`
  vencidos. Una orden con prima no tiene precio (el NIP no publica el precio de mercado de la plataforma):
  «—», al final.
- **Sin sats ni precio en dólares**: el par es el del activo (`QUSD/CUP`), el volumen va en la moneda y en el
  activo, y no hay precio de referencia.
- **Sus últimos `PLATFORM_SNAPSHOT_DAYS` días** (7 por defecto) de operaciones, sus órdenes disponibles
  y los borrados de esas operaciones, verificados en el navegador. En una plataforma de `PLATFORMS` la
  página los carga primero del snapshot del servidor (`/api/platforms/<pubkey>.json`) y verifica cada
  firma de las más nuevas a las más antiguas, por tandas y sin bloquear la página (el estado dice
  «verificando…» hasta que acaba; solo se muestra lo ya verificado); después pide a los relays solo lo
  nuevo, desde una hora antes del evento más nuevo ya verificado del snapshot, con todas las versiones
  nuevas de las órdenes, para que una tomada o cancelada mientras tanto salga del libro. Avisa «⚠ faltan
  N» si los relays tienen operaciones de esa hora que el snapshot no tiene (solo esa hora se puede
  comparar: lo anterior no se pide a los relays). Sin snapshot (`OTHER_PLATFORMS`, sitio estático,
  `ARCHIVE=false`, o si falla) las lee de los relays, página a página y con pausa (los relays cortan a
  quien pregunta muy rápido), las operaciones y los borrados no más atrás de esos días y las órdenes
  disponibles enteras. Un relay que rechaza el kind 35353 no cuenta como caído. Este sitio no firma la
  tasa de una plataforma.

## Seguridad

Las páginas llevan una política de seguridad de contenido (CSP, en una `<meta>` de `index.html` y
`node.html`, así que también vale en un alojamiento estático): solo los scripts, estilos y fuentes del
propio sitio, nada en línea; imágenes del sitio o `https` (la foto del nodo); y conexiones solo al sitio,
a los relays (`wss://`) y a las API de Yadio y Coinbase. El texto de los eventos nunca se inserta como HTML; y si alguien aun así consiguiera inyectar código en
la página, el navegador no lo ejecutaría ni lo dejaría conectarse a otros sitios. Sí podría cargar una
imagen de cualquier dirección `https` (permitidas para la foto del nodo), lo que revela la IP del
visitante a ese servidor. El único estilo en línea permitido, por su hash, es el que añade lightweight-charts para el logo
de atribución de TradingView. `tasak` envía además `frame-ancestors 'none'` (ningún otro sitio puede
mostrar este en un marco), que solo funciona como cabecera, y genera el icono (`favicon.svg`, la letra de
`SITE_NAME`; o `FAVICON`, un archivo del sitio) como archivo, porque la política no admite imágenes
`data:`.

## Funcionar aunque haya servicios bloqueados

Pensada para países o redes donde algunos servicios están bloqueados. La página no depende de ningún CDN: las librerías están copiadas en `web/vendor/`
(lightweight-charts 5.2.1 y nostr-tools 2.25.2), unos 105 KB comprimidos.

Servicios externos que usa y qué pasa si están bloqueados:

| Servicio | Para qué | Si está bloqueado |
|---|---|---|
| Relays Nostr | las órdenes, y los precios actuales que publica el nodo (`mostro-rates`: BTC/USD, referencia de la moneda frente al USD, libro de órdenes a precio de mercado) | sin ellos no hay datos (basta con que responda uno) |
| Yadio | solo si un nodo no publica `mostro-rates` válidos: una estimación de los precios actuales | USD/moneda no se puede calcular; BTC/moneda y sat/moneda siguen funcionando |
| Coinbase | BTC/USD histórico por hora, para la moneda/USD (la hora en que se tomó cada orden o, si no se sabe, en que se completó); no hace falta si el servidor del sitio da a cada orden su BTC/USD | se calcula con el BTC/USD actual (el del nodo o el de Yadio) y se avisa de que es aproximado |

## Archivo

Los relays guardan las órdenes unos 15 días y solo su última versión: cuando una orden se completa,
desaparecen la versión `pending` (precio de mercado o fijo) y la `in-progress` (cuándo se tomó). Los
`mostro-rates` del nodo (precio de BTC en cada moneda, de sus fuentes de precio) caducan a los 10 minutos. Para tener el
historial completo, el servidor de tasaK (`tasak`) se suscribe a los relays del `.env` y guarda todo lo
que publica el nodo, verificado (firma, autor y tipo), en una base de datos SQLite, `data/tasak.sqlite`
(`ARCHIVE_DIR` para cambiar la carpeta):

- `events`: cada evento firmado tal cual llegó: órdenes de todas las monedas y todas sus versiones, cada
  `mostro-rates` y los metadatos del nodo cuando cambian. Cualquiera puede volver a verificarlos.
- `event_relays`: qué relays enviaron cada evento y cuándo, para comprobar qué relay tenía qué.
- `yadio`: el BTC/USD de Yadio cada 5 minutos de las últimas 24 h, para rellenar los huecos cuando el
  archivo estuvo apagado.
- `orders`: las órdenes completadas, derivadas cada minuto de `events` y de `node_orders` (más abajo).
  Las abiertas se leen en vivo de los relays, y las canceladas o caducadas nunca cuentan. Cada una tiene
  su versión vigente, si fue a precio de mercado o fijo, cuándo se tomó y su BTC/USD de ese momento con
  su origen: el `mostro-rates` del nodo o, si no lo hay, Coinbase (velas de 1 minuto) o Yadio.
  Así, las órdenes de antes del archivo (o importadas de la base de datos del nodo) llevan el BTC/USD de
  Coinbase y las posteriores el del nodo: USD/moneda puede dar un pequeño salto entre unas y otras
  (suelen diferir menos de un 0,1 %), mientras que BTC/moneda y sat/moneda no cambian, porque salen
  solo de los eventos.
- `btc_prices`: los cierres de BTC/USD de 1 minuto de Coinbase, cada uno pedido una vez y guardado.

Debe estar siempre encendido: lo que pase mientras está apagado se pierde, salvo la última versión de
cada orden. Cada relay tiene una suscripción en vivo y, cada 5 minutos, una puesta al día de su historial
reciente que cubre las desconexiones. Ocupa alrededor de 1 MB al día. `ARCHIVE=false` sirve el sitio
sin archivar.

Con `PLATFORMS` guarda también en `events` todas las versiones de las órdenes y operaciones de las otras
plataformas (kinds 38383 y 35353) y las peticiones de borrado de esas operaciones. Nunca entran en
`orders` ni en la Tasa K. Los nodos y las plataformas tienen cada uno su suscripción y su puesta al día:
un relay que rechaza el kind 35353 sigue enviando los eventos de los nodos, y una plataforma añadida más
tarde recibe todo el historial que aún tengan los relays. El archivo lo guarda todo; `PLATFORM_SNAPSHOT_DAYS`
solo limita lo que sirve el snapshot de cada plataforma (ver [Tasa publicada](#tasa-publicada)).

También guarda todas las versiones de las órdenes de los nodos de `OTHER_MOSTRO_PUBKEYS` y su información
(kinds 38383, 0, 10002 y 38385), con su propia suscripción y puesta al día, para que un invitado sin eventos
en un relay no haga repaginar el historial de los nodos del sitio. No sus `mostro-rates`: se republican cada
pocos minutos y el servidor no pone precio a las órdenes de un invitado. Nunca entran en `orders`, en la Tasa
K ni en `/api/snapshot.json`; `GUEST_SNAPSHOT_DAYS` solo limita lo que sirve el snapshot de cada invitado.

Para que arranque solo como servicio, ver `server/tasak.service`. Los archivos diarios del antiguo
archivador en JavaScript (líneas `{"relay", "recibido", "evento"}`) se pueden importar; importarlos dos
veces no cambia nada:

```sh
tasak import-jsonl indexer/data/eventos/*.jsonl indexer/data/yadio/*.jsonl
```

El historial anterior al archivo lo puede recuperar el operador del nodo desde la base de datos de
Mostro. Sobre una copia (`sqlite3 mostro.db ".backup mostro-copia.db"`; un `cp` de la base de datos en
marcha se rechaza si su archivo `-wal` tiene cambios que aún no están en ella; con Docker, ver
[Docker](#docker)):

```sh
tasak import-mostro mostro-copia.db       # añade la clave pública del nodo si el .env tiene varios
```

Lee la copia en solo lectura e importa sus órdenes completadas (`success`) a la tabla `node_orders` del
archivo. Solo datos públicos de la operación (moneda, montos, prima, métodos de pago, horas, precio de
mercado o fijo), nunca claves, facturas ni la tabla de usuarios. Se unen a `orders`: una orden que
también está archivada como evento firmado conserva los datos del evento y toma de la base de datos lo
que los relays ya no tenían (cuándo se tomó, precio de mercado o fijo); las demás quedan marcadas como
sin firma («datos del nodo»). La base de datos no guarda la hora de completada: en esas se usa la del
bloqueo del escrow. Importar otra vez no cambia nada.

## Tasa publicada

Con el archivo encendido, cada 5 minutos el servidor calcula la Tasa K oficial desde su tabla `orders`,
con las mismas reglas que la cabecera (los nodos y la moneda del `.env`, los métodos de pago que no
oculta, y también las órdenes que solo vienen de la base de datos del nodo, marcadas como sin firma), y
la publica. La primera vez, cuando el archivo se ha puesto al día con todos los relays y `orders` con el
archivo (o a los 3 minutos, si algún relay no responde), para que una orden firmada en los relays nunca
salga como sin firma:

- **`/api/tasa.json`**: la tasa en BTC/moneda, USD/moneda y sat/moneda, las 24 h anteriores, su volumen
  y sus órdenes, su ventana, cuándo se actualizó y el id del evento firmado. Para bots, hojas de cálculo
  y aplicaciones que no hablan Nostr.
- **Un evento Nostr firmado**, si hay `SIGNING_KEY_FILE`: kind 30078 con `d = tasak`, contenido
  `{"BTC": {"CUP": …}, "tasak": {…}}`. La parte `tasak` lleva todo lo necesario para recalcularla sin
  relays ni Coinbase: cada orden de la ventana con sus montos, su momento y su BTC/USD (y su origen), si
  está firmada, la versión de las reglas y los decimales. Caduca a los 10 minutos.

- **`/api/snapshot.json`**: lo que necesita el sitio para pintar al instante, sin esperar a los relays:
  los eventos firmados de las órdenes completadas (todas sus versiones), el último `mostro-rates` y la
  información del nodo, las órdenes sin firma de la base de datos del nodo, el BTC/USD de cada orden con
  su origen y la última tasa firmada. No lleva las órdenes abiertas: el libro de órdenes sale en vivo de
  los relays.
- **`/api/platforms/<pubkey>.json`**, uno por clave de `PLATFORMS` (su clave pública en hexadecimal, no el
  nombre del `.env`): `{version, generated, days, events}`, los eventos firmados tal como se archivaron,
  del más nuevo al más antiguo: la última versión de cada operación publicada en los últimos
  `PLATFORM_SNAPSHOT_DAYS` días, la última versión de cada orden que sigue pendiente, no ha caducado y no
  se ha borrado, y los borrados de esas operaciones. El servidor solo los elige; la página los lee y los
  verifica como los de los relays. El de una clave que ya no está en el `.env` se borra al arrancar
  `tasak`. 7 días de una plataforma con mucha actividad (unas mil operaciones al día) son ~4,4 MB, 1 MB
  comprimidos.
- **`/api/nodes/<pubkey>.json`**, uno por nodo de `OTHER_MOSTRO_PUBKEYS` (en hexadecimal): `{version,
  generated, days, events}`, del más nuevo al más antiguo: todas las versiones de cada orden completada en
  los últimos `GUEST_SNAPSHOT_DAYS` días (aquellas cuya versión vigente es una operación completada,
  elegidas con las mismas reglas que la página) y el último perfil, relays e información del nodo. Sin
  `mostro-rates`, BTC/USD de cada orden ni tasa firmada: la tasa de un invitado se calcula en la página,
  que pasa sus órdenes a USD con Coinbase. El de un nodo que ya no está en el `.env` se borra al arrancar
  `tasak`.

Si hay clave, su clave pública va en `config.js` (`ratePubkey`), para que el sitio compruebe quién firmó
la tasa, y la FAQ («¿Quién firma la Tasa K y cómo lo compruebo?») la muestra como npub, para que cualquiera
pueda buscar y comprobar en Nostr los eventos del sitio.

El sitio servido por `tasak` carga primero el snapshot y pinta al instante; después los relays añaden lo
nuevo. Verifica los eventos del snapshot como los de los relays (autor, tipo, firma), muestra la Tasa K
firmada solo si la firmó `ratePubkey` (con un ⚠ si no coincide con la que calcula con los mismos datos),
marca las órdenes sin firma (◌) y dice la antigüedad de los datos del servidor. A los relays les pide
solo los últimos 7 días (más si las órdenes del nodo duran más) y avisa si el servidor no tiene alguna
orden completada que ellos sí. Sin el servidor, o si
falla, funciona como antes, solo con los relays; también si la URL cambia el nodo.

Su ventana termina siempre en la última orden completada (`to`); `empty_since` dice desde cuándo no hay
órdenes en las últimas 24 horas. Los valores se
redondean a `RATE_DECIMALS` decimales, como `toFixed` de JavaScript.

La clave debe ser solo para esto (ni la del nodo Mostro ni una personal) y estar fuera del repositorio:
`tasak` rechaza una clave dentro de `web/` o de la carpeta del archivo, o que puedan leer otros usuarios.

```sh
tasak keygen ~/.config/tasak/nsec    # muestra su npub; después SIGNING_KEY_FILE=~/.config/tasak/nsec
```

La Tasa K dice a qué precio se está cambiando la moneda; no está pensada como fuente de precio de mercado
para Mostro (por eso `d = tasak` y no `mostro-rates`): un nodo que pusiera precio a sus órdenes con ella
se la devolvería a sí mismo a través de las primas.

## Archivos

| Archivo | Qué es |
|---|---|
| `web/` | el sitio, la carpeta que se publica |
| `web/index.html` | la tasa: gráfica, libro de órdenes y órdenes ejecutadas |
| `web/node.html` | información del nodo Mostro |
| `web/js/` | los módulos de las páginas: cliente de relays (`nostr-client.js`) y almacén de eventos (`event-store.js`), compartidos por las dos páginas, gráfica, paneles, precios y estado, la gráfica de profundidad (`depth.js`, sus datos en `depth-curve.js`) y la página de otra plataforma (`platform.js`) |
| `web/test/` | pruebas de los módulos puros de las páginas que el servidor no usa (`node --test 'web/test/*.test.js'`): los datos de la gráfica de profundidad |
| `web/css/` | estilos de cada página |
| `web/i18n.js` | idioma (español / inglés): diccionario y traducción de textos |
| `web/common.js`, `web/common.css` | configuración, formato, colores y tarjeta del nodo, compartidos por las dos páginas |
| `web/vendor/` | librerías copiadas (sin depender de CDN) y la lista de métodos de pago por moneda de la app de Mostro (`mostro-payment-methods.js`) |
| `shared/` | lógica pura de la tasa (módulos ES: métodos de pago, órdenes, precios del nodo (`mostro-rates`), zonas horarias y periodos, unidades, Tasa K y velas, órdenes y operaciones de otras plataformas (`p2p.js`)), que usan las páginas (`tasak` la copia a `web/shared/`) |
| `shared/test/` | pruebas de `shared/` (`node --test 'shared/test/*.test.js'`, Node ≥ 22), datos reales fijos (`fixtures/`), los valores de referencia que el código debe reproducir (`expected.json`) y casos escritos a mano (`cases.json`): los vectores que también pasa la versión en Rust de esta lógica (`server/src/logic/`). `p2p.js` aún no tiene versión en Rust: el servidor no calcula nada con las otras plataformas |
| `server/` | el servidor de tasaK en Rust (`tasak`): lee el `.env`, genera `web/config.js`, sirve `web/` y archiva los eventos del nodo; su servicio de systemd es `server/tasak.service`. `src/logic/` es la lógica de `shared/` en Rust, comprobada con los mismos vectores (`server/tests/shared_vectors.rs`); `server/tests/config-cases.json` es el `web/config.js` que debe salir de cada `.env` (`cargo test`) |
| `Dockerfile`, `docker-compose.yml`, `Caddyfile` | la imagen de Docker (`tasak` con `web/` y `shared/`) y un despliegue de ejemplo, con Caddy para HTTPS (ver [Docker](#docker)) |
| `.github/workflows/release.yml` | publica una versión al empujar una etiqueta `vX.Y.Z` (debe coincidir con `server/Cargo.toml`): los binarios estáticos y la imagen de Docker (amd64 y arm64, en GHCR), tras comprobar que funcionan; lanzada a mano, o en un pull request que la cambie, solo compila y comprueba |
| `.github/workflows/ci.yml` | las comprobaciones de cada pull request y de cada push a `main`: `cargo fmt`, `clippy` y `cargo test` del servidor, `node --test` de `shared/` y `web/test/`, `tools/reference.mjs`, `tools/snapshot.mjs`, `tools/platform-snapshot.mjs` y `tools/guest-snapshot.mjs` en Chrome headless (tras `tasak build`) y la imagen de Docker (se construye, arranca y sirve el sitio) |
| `tools/` | comprobaciones de desarrollo en Chrome headless (Node, sin dependencias); `node tools/reference.mjs` comprueba que `web/` calcula con datos fijos los valores de `shared/test/expected.json`, sin el servidor; `node tools/snapshot.mjs`, con el snapshot de un servidor y una tasa firmada; `node tools/platform-snapshot.mjs`, la página de una plataforma con y sin su snapshot; `node tools/guest-snapshot.mjs`, la página de un nodo invitado con y sin su snapshot |

## Idiomas

La página está en español e inglés. El idioma se elige, por este orden: `?lang=` en la URL,
el selector ES · EN (se recuerda en el navegador), `LANGUAGE` del `.env` y, si no, el idioma del navegador.
Los textos originales están en español; las traducciones están en `web/i18n.js` (`EN`). Para añadir
otro idioma basta con otro diccionario igual.

## Licencia

[MIT](LICENSE). El código de terceros en `web/vendor/` mantiene sus propias licencias (ver `web/vendor/README.md`).
