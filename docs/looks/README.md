# Tandem's look: Risk first

Three look directions were drawn on a made-up pull request; Risk first was chosen (docs/decisions.md, 14 Dec 2026). The two not chosen, Ledger and Margin, were removed in the final pass; they are in the history before 0.1.0.

The pictures below are the mock every screen is built to: the **review tab** (a full main-area tab, 1190 px wide) and the **sidebar panel** (394 px), in Orca's dark and light themes. They were taken with `orca plugin shot` from a development plugin, since removed.

| | Dark | Light |
|---|---|---|
| Review tab | ![](risk-first-review-dark.png) | ![](risk-first-review-light.png) |
| Sidebar | ![](risk-first-sidebar-dark.png) | ![](risk-first-sidebar-light.png) |

**Idea:** the risky parts are a large amber block with a checklist you tick before approving. Everything else is small, and the decision sits in a bar that stays on screen. With no risks, the block is one green line ("Nothing risky found") and the page is quiet.

- Colours, radius and fonts come from Orca's theme variables, so the screens follow the user's theme and font. The mock shots used an Orca interface font that looks typewritten.
- Tandem adds four colours: amber for risk, teal for agents, and green and red for the diff, each with a light and a dark value (`editor/review.css`). Risk is never shown by colour alone: risky lines also get a warning icon in the gutter.
- Risky files come first, each risk links to its line, and the agent's comment is a labelled band that cannot be mistaken for a person's.
- The sidebar can use only Orca's own components, so it follows the look only partly: a warning-bordered box and coloured badges, with no colour field and no checklist.
- **Contrast:** in the light theme Orca draws a warning Callout's title in #ca8a04, 2.8:1 on #fafafa, below the 4.5:1 text needs, and Tandem cannot restyle it. So Tandem does not use the warning Callout: it draws the notice as a Box with a warning border and puts the words in warning-tone Text (#906406, 5.0:1).
