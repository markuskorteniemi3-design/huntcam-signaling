# Koirien hallinta

Koirat tallennetaan nykyiseen `users/{uid}/dogs/{id}`-kokoelmaan. API käyttää
Firebase ID-tokenin käyttäjää. Laitetokenilla tai pyynnön owner_uid-kentällä ei
voi lukea tai muuttaa koiria. Firestore-sääntöjä ei muuteta.

| Pyyntö | Toiminto |
|---|---|
| GET /api/dogs | Omat koirat, omat kamerat ja niiden tilatiedot. |
| POST /api/dogs | Lisää koira; request_id tekee tallennuksen uusinnasta idempotentin. |
| PATCH /api/dogs/{id} | Nimi, rotu, käyttäjän tilamerkintä ja kameraliitokset. |
| DELETE /api/dogs/{id} | Arkistoi profiili ja irrottaa sen kamerat. |
| POST /api/dogs/{id}/select | Valitsee koiran kameran Live- ja Kartta-sivuille. |

Nimi on 1–60 merkkiä ja rotu valinnainen, enintään 100 merkkiä. Tila on
`ready`, `hunting` tai `rest`: käyttäjän oma merkintä, ei kameran virtaohjaus.
`device_ids` sisältää enintään 20 omalle tilille rekisteröityä kameraa.
Vanha `device_id` säilytetään ensimmäisen kameran tunnuksena yhteensopivuutta
varten. Omistajuus, laitetunnistus ja laitetokenit säilyvät laiterekisterissä.

## Nykyiset tiedot ja kamerat

Ensimmäinen käyttö säilyttää nykyiset koiradokumentit, nimet, kynnysarvot ja
muut kentät. Liitokset tunnistetaan aiemmasta laitetunnuksesta tai yksiselitteisesti
samannimisestä koirasta. Tyhjään koiraluetteloon tuodaan vain omien rekisteröityjen
laitteiden olemassa olevat koiranimet. Rotua ei arvata. Epäselvää olemassa olevaa
profiilia ei yhdistetä arvaamalla. Alustus merkitään käyttäjädokumenttiin ja
suoritetaan transaktiossa kerran; poistettua koiraa ei tuoda takaisin.

`huntcam_preferences.device_dog_ids` on kameran ja koiran liitostaulu.
Koira voi käyttää useita kameroita, kamera yhtä koiraa kerrallaan.
Uusi liitos siirtää kameran tarvittaessa pois edellisen koiran `device_ids`-
listalta samassa transaktiossa. Lomake kertoo, miltä koiralta kamera siirtyy.
Kameran asetuksissa koira valitaan samasta luettelosta; valinta voi olla myös
"Ei liitettyä koiraa". Vanhan asiakasversion koiran nimen muokkaus tuetaan ja
päivitetään samaan profiiliin sekä kaikkiin sen kameroihin.

Koiran nimen muutos päivittää `device_names.{device_id}.dog_name`-kentät,
joita tulevat havainnot ja ilmoitukset käyttävät. Vanhoja havaintoja,
ilmoitushistoriaa, tallenteita tai reittejä ei nimetä uudelleen eikä poisteta.
Arkistointi poistaa koiran luettelosta ja irrottaa liitokset; fyysinen kamera
säilyy käyttäjän tilillä ja voi lähettää tietoa. Ilman koiraliitosta tulevissa
ilmoituksissa käytetään kameran nimeä. Historiatiedot säilyvät.

Koiran valinta käyttää nykyistä aktiivista kameraa, jos se kuuluu koiralle,
muuten ensimmäistä liitettyä kameraa. Ilman kameraa valinta ei vaihda seurannassa
olevaa laitetta ja palauttaa dog_has_no_camera. Sovellus päivittää myös
nykyisen activeDeviceId App Staten.

## GPS

Vain tunnistautuneen sensor-yhteyden sijaintiviesti voi päivittää GPS-tilaa.
Koordinaatit tarkistetaan, ja fixin ikä luetaan gps_fix_age_ms-kentästä.
Tuoreeksi hyväksytään enintään 45 sekuntia vanha fix. Puuttuva/virheellinen
ikä tai (0,0) ei tuota tuoretta GPS-tilaa. Pelkkä kameran tai puhelimen
palvelinyhteys ei ole GPS-fix. Tallennetaan vain fixin aika tilan näyttämistä
varten; nykyistä kartan GPS-viestiä ei muuteta.

## Käyttöönotto

FlutterFlow-paketti korvaa KoirienHallinta-sivun esimerkkikoirat omilla
tiedoilla, lisää reitin Asetukset-sivun koirariviltä ja päivittää Kamerat-sivun
koiravalinnan. Uusia pub.dev-riippuvuuksia, laitetokeneita, ympäristömuuttujia
tai CM5-ohjelman muutoksia ei tarvita.

Testit kattavat nykyisten tietojen säilymisen, omistajuuden, tallennuksen
uusinnan, liitosten siirron, kameranäkymän yhteensopivuuden, arkistoinnin,
valinnan, aidon fixin iän sekä kirjoitusviitteiden rajaamisen omaan kokoelmaan.
HTTP-rajapinta ja server.js:n sisäänmenot ajetaan eristetyillä SDK-korvikkeilla.
Oikea kirjautunut käyttäjä, FlutterFlow-käännös ja laitteelta saapuva sijainti
varmistetaan Test Modessa käyttöönoton jälkeen.
