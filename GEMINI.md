# Instrucciones del Proyecto — Web Autónoma LaLiga Fantasy

Quiero construir una página web autónoma para mi liga privada de LaLiga Fantasy. No sé programar, así que encárgate de crear todos los archivos, explícame con palabras sencillas qué hace cada uno y dime exactamente qué datos necesitas de mí o qué botón tengo que pulsar en cada paso.

### Arquitectura del proyecto (3 piezas separadas)
1. **Extractor de datos (`fetch_league.py` en Python):**
   - Se conecta a la API no oficial de LaLiga Fantasy (`fantasy-api.llt-services.com` / `api-fantasy.llt-services.com`).
   - Lee las credenciales (token, refresh token si aplica y `LEAGUE_ID`) desde variables de entorno (archivo `.env` en local y Secrets en GitHub).
   - Debe incluir un archivo `.gitignore` para no subir nunca el `.env` ni contraseñas.
   - Descarga la clasificación actual, puntuaciones por jornada y valores de plantilla de cada participante.
   - Guarda todo limpio en un archivo `datos.json`.

2. **Página web (`index.html` + CSS + JS / Chart.js):**
   - Es una web estática que NO se conecta a LaLiga Fantasy ni contiene credenciales.
   - Lee únicamente el archivo `datos.json` para mostrar: clasificación general, gráficas de evolución de puntos por jornada y valor de plantilla de cada equipo.
   - Diseño moderno, modo oscuro y adaptado para verse bien en el móvil.

3. **Automatización (GitHub Actions + GitHub Pages):**
   - Archivo `.github/workflows/actualizar.yml` que ejecute `fetch_league.py` automáticamente de forma programada (por ejemplo, una vez al día), actualice `datos.json` y publique los cambios.
   - Los tokens se leerán desde los Repository Secrets de GitHub.

### Cómo vamos a trabajar
No crees todo de golpe. Vamos paso a paso y no avances a la siguiente fase hasta que yo te confirme que la actual funciona:
- **Fase 1:** Crea la estructura de carpetas, `.gitignore`, `.env.example` y `fetch_league.py`, y guíame para obtener mi `LEAGUE_ID` y mi token de sesión y probar que se genera `datos.json` con datos reales.
- **Fase 2:** Con el `datos.json` real ya creado, construye `index.html` y ábrelo para comprobar que se ve bien.
- **Fase 3:** Prepara el archivo de GitHub Actions y guíame paso a paso para subirlo a GitHub, configurar los Secrets y activar GitHub Pages.

### Regla de publicación (SIEMPRE obligatoria)
- **NUNCA hagas `git push` a la web pública automáticamente.** Cualquier cambio o idea nueva debe lanzarse SIEMPRE primero en local (`http://localhost:8000`) para que el usuario lo pruebe, y solo se subirá a GitHub Pages cuando el usuario dé explícitamente el OK («súbelo» / «publícalo»).
