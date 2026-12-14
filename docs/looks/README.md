# Tandem: three look directions

Pick one. Each direction is shown on the same sample pull request (made up: "Kettle", a recipe-sharing app) as the **review tab** (a full main-area tab, 1190 px wide) and the **sidebar panel** (394 px, the width Orca draws for `orca plugin shot --width 360`), in Orca's dark and light themes.

Every shot was taken with `orca plugin shot` from the development plugin in `looks/` (`local.tandem-looks`, since unloaded). File names say the theme: `-dark.png` is Orca's dark theme and `-light.png` is Orca's light theme.

All three share these points, so they are not what you are choosing between:
- Colours, radius and fonts come from Orca's theme variables, so each tab follows the user's theme and font. The shots use this machine's Orca interface font (Lucida Sans Typewriter), which is why the text looks typewritten.
- Tandem adds four colours: amber for risk, teal for agents, and green and red for the diff. Each has a light and a dark version. Risk is never shown by colour alone: risky lines also get a warning icon in the gutter (Ledger, Risk first) or a wavy underline (Margin).
- The sidebar can only use Orca's own components (list, badge, bordered box, text tones). It cannot draw highlights, colour fields or a comment margin. So the three sidebars differ far less than the tabs.

## 1. Ledger

**Idea:** the review reads like Orca itself: a quiet table of facts where the two risky rows are the only coloured thing on the screen.

| | Dark | Light |
|---|---|---|
| Review tab | ![](ledger-review-dark.png) | ![](ledger-review-light.png) |
| Sidebar | ![](ledger-sidebar-dark.png) | ![](ledger-sidebar-light.png) |

- Good: it looks native, so it is calm, familiar and the cheapest to build. The sidebar follows it fully: plain rows, with the risky count as the only coloured text.
- Good: the summary is a fixed table (Product, Lately, This PR, Risky, Check, Size), so every PR's summary reads in the same order.
- Bad: the risks are only a tinted row in a table. A reader skimming fast can still pass over them, and nothing asks them to confirm they looked.

## 2. Risk first

**Idea:** the risky parts are a large amber block with a checklist you tick before approving. Everything else is small, and the decision sits in a bar that stays on screen.

| | Dark | Light |
|---|---|---|
| Review tab | ![](risk-first-review-dark.png) | ![](risk-first-review-light.png) |
| Sidebar | ![](risk-first-sidebar-dark.png) | ![](risk-first-sidebar-light.png) |

- Good: the risks are impossible to miss. They are the biggest thing on the screen, each links to its line, and "2 checks left" sits next to Approve.
- Good: risky files are listed first, risky lines are amber in the diff, and the agent's comment is a labelled band that cannot be mistaken for a person's bubble.
- Bad: it is loud on every PR, even an easy one. The sidebar follows it only partly: a warning-bordered box and coloured badges, with no colour field and no checklist.
- Contrast: in the light theme, Orca draws a warning Callout's **title** in #ca8a04, which is 2.8:1 on #fafafa, below the 4.5:1 text needs. It is Orca's own component, and Tandem cannot restyle it. A Callout with no title still draws a default "Warning" title in the same colour. So Tandem does not use the warning Callout: it draws the notice as a Box with a warning border and puts the words in warning-tone Text (#906406, 5.0:1), as this mock now does. The border keeps the lighter amber, but the words carry the meaning.

## 3. Margin

**Idea:** the review reads like a marked-up document. The summary is a short briefing with the risky sentences highlighted, and comments sit in a margin beside the code, like notes on paper.

| | Dark | Light |
|---|---|---|
| Review tab | ![](margin-review-dark.png) | ![](margin-review-light.png) |
| Sidebar | ![](margin-sidebar-dark.png) | ![](margin-sidebar-light.png) |

- Good: the code is never interrupted by comments, and people and agents read as two voices side by side.
- Good: the highlighted sentences in the briefing work well for skimming, and the decision panel sits at the top right.
- Bad: the margin takes 330 px from the code (long lines scroll), and notes on nearby lines will collide and need stacking logic. The sidebar can barely follow it: a warning-coloured sentence, no highlight and no margin.

## Recommendation: Risk first

A reader skimming fast must not miss the risky parts. Risk first is the only direction where missing them takes effort: the risks are the biggest block on the screen, and the checklist next to Approve makes looking at them a step of approving. Its loudness on easy PRs has a simple fix: with no risks, the block becomes one green line ("Nothing risky found") and the page falls back to Ledger's quiet layout. That gives us Ledger's calm for free. Its sidebar is also the most useful of the three, because the warning box points to the PR that needs care.

## Not in these mocks

- Loading, empty and error states, and narrow (phone-width) layouts. These are look directions, not product screens; they come with the chosen direction.
- Real data and clicks: the buttons and checkboxes do nothing.
