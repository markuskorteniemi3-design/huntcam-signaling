# Asetussivun palvelinsopimus

Asiakas tallentaa omat asetuksensa `users/{uid}.huntcam_preferences`-karttaan.
Palvelin lukee asetukset ilmoituksen jonottavan Firestore-transaktion sisällä.

| Kenttä | Oletus | Vaikutus |
|---|---|---|
| `animal_alerts_enabled` | `true` | Uusien eläinilmoitusten lähetys. |
| `target_animals` | kaikki palvelimen hyväksymät lajit | Ilmoitettavat lajit. Tyhjä lista tarkoittaa nollaa lajia. |
| `battery_alerts_enabled` | `true` | Tuoreeseen akkumittaukseen perustuva hälytys. |
| `low_battery_percent` | 20 | Hälytysraja, sallittu 5–50 %. |
| `disconnect_alerts_enabled` | `true` | Koiralaitteen yhteyskatkoshälytys. |
| `disconnect_seconds` | 120 | Viive, sallittu 60–600 s. |
| `device_names.{device_id}.dog_name` | laiterekisterin nimi | Ilmoituksen nimi ja uusien havaintojen koiranimi. |
| `device_names.{device_id}.camera_name` | laitetunnus | Asiakkaan kameran näyttönimi. |

`active_device_id`, `map_type` ja `precise_gps` ovat asiakkaan käyttämiä
asetuksia. Ne eivät muuta laitteen omistajuutta tai kirjautumisoikeutta.
Kohde-eläimien valinta suodattaa ilmoituksia; se ei muuta CM5:n tunnistusmallia.

Palvelin päivittää rekisteröityjen laitteiden yhteystilan
`users/{uid}.huntcam_devices.{device_id}`-karttaan. Tunnistautuneet
`sensor`-yhteydet ja niiden pong-vastaukset pitävät yhteystiedon tuoreena.
Katselijan tai puhelimen yhteys ei merkitse koirakameraa yhteydessä olevaksi.
Palvelimen hyväksymät ilmoituslajit ilmoitetaan `alert_animals`-kentässä.
CM5:n mallin todellisia tunnistusluokkia ei päätellä tästä listasta.

Yhteyskatkoshälytys lähetetään kerran katkosjaksoa kohti. Uudelleenyhteys
virittää hälytyksen uudelleen. Uusi palvelinprosessi odottaa lisäksi
käyttäjän asettaman viiveen ennen katkosten ilmoittamista. Palvelimen on
oltava käynnissä; Renderin nukkuminen tai palvelimen oma katkos voi viivästyttää
ilmoituksia. Yhteydessä-tila ei takaa toimivaa videokaappausta tai GNSS-fixiä.

## Akku

CM5:ssä ei tällä hetkellä ole akkumittausta. Ilman mittausta tilatietoon ei
lisätä varaustasoa eikä akkuhälytystä lähetetä.

Myöhempi mittaus voi lähettää `POST /api/device-status`:

```json
{"battery_percent":55,"measured_at_ms":1797499000000}
```

Pyyntö käyttää nykyistä laitetunnistusta: `X-Huntcam-Device` ja Bearer-muotoinen
CM5:n laitetoken. JSON-esimerkin aikaleima korvataan oikean mittauksen
Unix-ajalla millisekunteina. Sallitut arvot ovat 0–100 %, enintään 3 min vanha
mittaus ja enintään 30 s tulevaisuudessa. Tunnistautunut sensor-WebSocket voi
lähettää saman tiedon `type: device_status` -viestissä. Katselija ei voi tehdä sitä.

Akkuhälytys ei toistu ennen kuin varaustaso on noussut vähintään 5
prosenttiyksikköä rajan yläpuolelle. Terveysilmoitukset käyttävät samaa
`ff_push_notifications`-jonoa kuin eläinilmoitukset ja avaavat asetussivun.

## Varmistus

`npm test` ajaa 22 testiä ilman Firebase- tai FCM-verkkoyhteyttä. Mukana ovat
ilmoitusjonon sopimustestit sekä aidon palvelimen HTTP/WebSocket-sisäänmenojen
testit eristetyillä SDK-korvikkeilla. Puhelimen ja FlutterFlow'n käyttöönotto
testataan erikseen. Firestore-sääntöjä, laitetokeneita, tunnistusrajaa,
kameranvaihtoa tai videon tallennusta ei muuteta tässä palvelinmuutoksessa.
