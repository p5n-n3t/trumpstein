# Trumpstein website analytics

The root layout loads the Tianji website tracker after the page becomes interactive. Tianji records page views and handles client-side navigation. The catalogue does not send a second page-view event.

| Event | Recorded when |
| --- | --- |
| `dossier_open` | A visitor follows an entry link from either side of a catalogue card. |
| `source_open` | A visitor follows an external source link from a card or dossier. |

These custom event attributes send no search queries, chat text, or source URL properties. Use the events alongside page views to measure catalogue engagement and source readership. Compare event counts separately. A visitor can open a source directly from a card, so the two counts alone do not measure a sequential funnel.

To check a release, open the public catalogue in a browser, open a dossier, and follow one source link. In Developer Tools, confirm that the tracker loaded once and its event requests succeeded. In Tianji, open **Website**, select the Trumpstein site, and check recent page views and the two event names in the website's event analysis. Allow a few seconds for the tracker to send its event batch. Heatmaps are outside this integration.
