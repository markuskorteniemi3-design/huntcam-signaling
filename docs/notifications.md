# Ilmoitushistoria

Ilmoitussivu lukee kirjautuneen käyttäjän oman historian palvelimelta. Kaikki
datapyynnöt vaativat Firebase Authenticationin ID-tokenin Bearer-otsakkeessa.
Omistaja otetaan vain varmennetusta tokenista. CM5:n laitetoken ei kelpaa.

## Tietomalli

Historia tallentuu alikokoelmaan
`users/{uid}/huntcam_notification_history/{notificationId}`. Uusi historiarivi
kirjoitetaan samassa transaktiossa kuin eläin-, akku- tai yhteyskatkosilmoitus
jonotetaan. Historiarivi tarkoittaa ilmoitustapahtumaa, ei puhelimen tai
VHF-käsilaitteen vahvistamaa vastaanottoa.

Ensimmäinen haku tuo palvelimen aiemmat, vain kyseiselle käyttäjälle osoitetut
`ff_push_notifications`-dokumentit historiaan. Tuonti kulkee 200 dokumentin
erissä. Valmiita historiarivejä tai lukukuittauksia ei korvata. Sovelluksen
vanhoja Roki-, GPS-, akku- ja firmware-esimerkkitekstejä ei tuoda tietokantaan.

Järjestys perustuu `created_at`-kenttään ja dokumenttitunnukseen. Molemmat
sisältyvät sivutuskursoriin, joten sama millisekunti ei aiheuta aukkoja.
Luokkasuodatus tehdään enintään 200 järjestetyn rivin erässä palvelimella.
Käytössä ovat tavalliset yhden kentän indeksit; uutta yhdistelmäindeksiä tai
asiakkaan Firestore-sääntöjen muutosta ei tarvita.

## Rajapinta

| Pyyntö | Toiminta |
|---|---|
| `GET /api/notifications?category=all&limit=50&cursor=...` | Hakee oman historian sivun. |
| `POST /api/notifications/{id}/read` | Kuittaa oman ilmoituksen luetuksi. |
| `DELETE /api/notifications` | Piilottaa ennen tyhjennyshetkeä syntyneet ilmoitukset omasta historiasta. |
| `OPTIONS /api/notifications...` | Selaimen CORS-esikysely; ei palauta ilmoitustietoja. |

Suodattimet ovat `all`, `animal`, `error`, `battery`, `connection`, `system` ja
`vhf`. VHF-luokka ei muodosta radioon liittyvää tilatietoa tai kuittausta itse.

Tyhjennys tallentaa käyttäjäkohtaiseen dokumenttiin aikarajan
`huntcam_notification_history_cleared_at`. Se ei poista havaintoja, videoita,
lähetysjonon dokumentteja tai muiden käyttäjien historiaa. Myöhemmin syntyvät
ilmoitukset näkyvät normaalisti. Toiminto vahvistetaan käyttöliittymässä.

Rajapinta sallii CORS-pyynnöt ilman evästetunnistusta. Jokainen dataa hakeva
tai muuttava pyyntö vaatii silti varmennetun käyttäjätokenin. Tunnuksia,
tokenien sisältöä tai kuva/video-URL:eja ei kirjoiteta lokeihin.

## Käyttöliittymä

FlutterFlow'n `HuntCamNotificationHistory`-widget korvaa ilmoitussivun
esimerkkisisällön. Kortin avaus tallentaa lukukuittauksen. Eläinkortti avaa
alkuperäisen havainnon vasta käyttäjän omistajuuden tarkistuksen jälkeen;
muut kortit avaavat tapahtuman tiedot. Akun varausta ja GPS-sijaintia näytetään
vain, jos tapahtumassa on todellinen arvo. Kartta-, Live-, Havainnot- ja
Asetukset-siirtymät käyttävät projektin nykyisiä sivunimiä.

`npm test` sisältää historian lisäksi aiemmat hälytys- ja sisäänmenotestit.
Aidot Firebase/Firestore-pyynnöt, FlutterFlow-käännös ja puhelimen käyttö
tarkistetaan käyttöönotossa erikseen.
