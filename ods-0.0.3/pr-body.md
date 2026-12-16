<!-- claude-projects-attribution: {"github_login":"joepio"} -->
Henri, dank voor het oppakken van 0.0.3 en `AanwezigeDeelnemer`. Deze PR maakt 0.0.3 compleet: alles wat de ODS v2-hoofdspecificatie beschrijft, gaat nu ook door de feed. Daarmee kan een afnemer de hele besluitvorming synchroniseren: wie er was, wie wat zei, wie hoe stemde, wat er besloten is en waar dat in de video zit.

## Wat erin zit

1. **Geen `resourceUrl` meer in `FeedRecord`.** Bij een upsert staat het adres al in `data.url`, een delete heeft geen adres. `data` is dezelfde representatie als die van de resource-endpoints.
2. **`url` is altijd het Resources-endpoint**, ook in verwijzingen, zodat een verwijzing één op één te koppelen is aan de resource.
3. **Alle resources uit v2 in feedvorm**, elk met `bronidentificatie`, `url`, `dossiertype` als discriminator, een collectie- en item-endpoint en een waarde in `ResourceType`:
   - stemmen: `Stemming`, `Stem`, `StemresultaatPerFractie`, `Besluit`
   - videotulen: `Mediabron`, `Spreekfragment`, en `Agendapunt.mediafragmenten` (waar een agendapunt in de opname zit)
   - personen en partijen: `NatuurlijkPersoon`, `Fractie`, `FractieLidmaatschap`, `DagelijksBestuur`, `DagelijksBestuurLidmaatschap`
   - `Indiener`, `OrganisatorischeEenheid`, en de ontbrekende velden van `InformatieObject` (`motietype`, `vraagtype`, `portefeuillehouder`, `genotuleerdevergadering`, `zaken`, ...)
4. **Getoetst aan wat leveranciers vandaag publiceren.** We hebben het model naast de data gelegd die [OpenBesluitvorming](https://openbesluitvorming.nl) uit Notubiz, iBabs, GemeenteOplossingen en Parlaeus haalt. Wat daar binnenkomt, past; de tabel staat in de readme. Daarvoor zijn een paar velden toegevoegd die niet in v2 staan: `Stemming.aantallen` en `uitslagtekst`, `Mediabron.streamurl` en `transcriptiesoort`, `Spreekfragment.sprekernaam`, `Agendapunt.indicatiekop`.

## Keuzes om naar te kijken

De onderbouwing staat in [`versie 0.0.3/readme.md`](https://github.com/VNG-Realisatie/ODS-Open-Raadsinformatie/blob/voorstel-0.0.3-compleet/docs/event%20polling/versie%200.0.3/readme.md). Kort:

- **Verwijzingen lopen naar boven.** Een stem verwijst naar haar stemming, niet andersom. De omgekeerde lijsten uit v2 (`Stemming.stemmen`, `AanwezigeDeelnemer.stemmen`, ...) zijn weggelaten: in een feed zou één nieuwe stem anders ook de stemming, de deelnemer en de persoon opnieuw publiceren.
- **Een stemming mag alleen aantallen hebben.** Niet elke bron publiceert stemmen herleidbaar naar personen.
- **`Stem.fractie`** legt de fractie vast op het moment van stemmen, zodat de uitslag per fractie niet verschuift bij een latere afsplitsing.
- **`StemmingResultaat` is `aangenomen` / `verworpen` / `staken`** in plaats van `voor` / `tegen` / `gelijk`, om verwarring met `StemKeuze` te voorkomen.
- **Geen adres bij een indiener.** Een indiener zonder publieke rol is meestal een inwoner; zijn adres hoort niet in een open feed.
- **Veldnamen in kleine letters**, zoals in 0.0.2. Dat raakt ook `AanwezigeDeelnemer` (`natuurlijkpersoon`, `aanvangaanwezigheid`). Als je liever camelCase uit v2 aanhoudt, passen we dat graag voor alle resources tegelijk aan.

`openapi_delta.yaml` heb ik niet aangeraakt. `redocly lint --extends=minimal` valideert schoon.

Splits of schrap gerust; het feedcontract zelf is ongewijzigd ten opzichte van 0.0.2.
