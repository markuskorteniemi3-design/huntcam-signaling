# Kameroiden hallinta

Kameraluettelo perustuu palvelimen nykyiseen laite- ja omistajarekisteriin.
Asiakkaan käyttäjädokumenttiin lisäämä tunnus ei rekisteröi laitetta eikä muuta
omistajuutta. API ei palauta laitetokeneita, muiden käyttäjien kameroita tai
ylläpitotietoja. Käyttäjä tunnistetaan Firebase ID-tokenista; laitetoken ei käy.

| Pyyntö | Toiminto |
|---|---|
| GET /api/cameras | Omat kamerat, valittu kamera ja saatavilla olevat tilatiedot. |
| PATCH /api/cameras/{id} | Kameran ja koiran näyttönimi sekä active:true. |
| POST /api/cameras/{id}/probe | Laitteen sensor/video-WebSocket-yhteyden ping/pong-testi. |
| POST /api/cameras/resolve | QR- tai laitetunnuksen haku omasta rekisteristä. |

Kaikki tietopyynnöt vaativat Authorization: Bearer <Firebase ID-token>.
Nimet tallentuvat samoihin huntcam_preferences.device_names-kenttiin kuin
Asetuksissa. Valinta tallentuu active_device_id-kenttään. Muut asetukset,
muiden laitteiden nimet ja vanhojen havaintojen koiranimet säilyvät.

## Yhteys ja mittaukset

online perustuu parhaillaan avoimeen, laitetunnistettuun sensor- tai
video-yhteyteen. Puhelimen viewer/telemetry-yhteys ei tee kamerasta onlinea.
Testi lähettää satunnaisen WS-ohjauspingin ja odottaa juuri sen pong-vastausta
enintään neljä sekuntia. Se kertoo palvelinyhteyden vasteajan; se ei vahvista
kameran kuvaa, GNSS-fixiä, VHF-vastaanottoa tai ohjelmistopäivitystä.
Testien väli on vähintään 10 sekuntia/laite. Odottavat testit yhdistetään.

Puuttuvaa akkua, signaalia tai firmwareversiota ei täydennetä esimerkkiarvoilla.
Vanhaan akkumittaukseen liitetään aika ja battery_fresh:false kolmen minuutin
jälkeen. Uusi valinnainen laitetieto voidaan lähettää nykyisellä laitetokenilla
POST /api/device-status tai sensor-WS:n type:device_status-viestinä:

```json
{"firmware_version":"CM5-oma-versio","network_type":"4G","signal_dbm":-95}
```

Akku säilyy valinnaisena; battery_percent sekä measured_at_ms toimivat kuten
aiemmin. Verkkotyypit: 2G, 3G, 4G, 5G, WiFi, Ethernet. Signaali -140…-20 dBm.
Versioteksti enintään 60 merkkiä. measured_at_ms enintään kolme minuuttia vanha
ja enintään 30 s tulevaisuudessa. Vastaanotto ei lisää puuttuvaa akkumittausta.
Nykyinen CM5 ei välttämättä lähetä näitä uusia kenttiä; se näytetään käyttöliittymässä.

## QR

Tuetut muodot ovat pelkkä laitetunnus, huntcam://camera/{device_id} ja JSON
{"type":"huntcam","device_id":"cm5-sisu-001"}. Tunnus ei ole salaisuus.
Koodi ei sisällä laitetokenia. Lukeminen vain hakee jo omalle tilille
rekisteröidyn kameran ja avaa sen asetukset; se ei siirrä omistajuutta.
Uusi fyysinen kamera tarvitsee ensin ylläpidon rekisteröinnin nykyiseen
palvelimen laiterekisteriin sekä sille kuuluvan laitetunnistuksen.

## Käyttöönotto ja rajat

FlutterFlow-paketti korvaa KameroidenHallinta-sivun esimerkkikortit ja lisää
reitin Asetukset-sivun kamerariviltä. QR-lukija käyttää mobile_scanner 7.5.1
-pakettia. Haku toimii myös käsin syötetyllä tunnuksella ilman kameran lupaa.
Valittu kamera päivitetään myös olemassa olevaan activeDeviceId App Stateen,
jota Live käyttää. Kartta lukee saman valinnan käyttäjän asetuksista.

Ohjelmisto-painike kertoo todellisen versiotiedon, jos laite on lähettänyt sen.
Etäpäivitys ei ole käytössä: siihen tarvitaan CM5:n ajossa olevan ohjelman
ja turvallisen päivitysmekanismin toteutus. VHF- ja virransäästöohjaus eivät
sisälly tähän muutokseen. Sovittu virransäästön sijaintiväli on 30 sekuntia.

Palvelintestit kattavat omistajuuden, nimi-/valintapäivitysten rajauksen,
QR-tunnusten tarkistuksen, puuttuvat/vanhat mittaukset ja ping/pong-korrelaation.
HTTP-API ja palvelimen uudet sisäänmenot testataan myös ajamalla oikea HTTP-
käsittelijä sekä server.js eristetyillä Firebase/WebSocket-testikaksoisilla.
FlutterFlow'n käännös, kameran käyttöoikeus, puhelimen QR-luku ja oikean CM5:n
yhteystesti tarkistetaan käyttöönotossa; niistä ei väitetä testiä paikallisesti.
