---
description: "Use anytime an artifact is created for human consumption; default to the most user-friendly visual version (styled HTML unless plain text or Markdown is requested)."
parent: Job
---
Use this Concept anytime an artifact is created for human consumption. Default to the most user-friendly visual version (styled HTML over plain text or Markdown, unless the user asks for plain text or Markdown).

The look is Apple-like: white space, sans-serif type, quiet colour, one accent. There are no serif fonts.

An artifact can be anything the user asks for: a document, slides, a dashboard, an interactive diagram, a one-pager, or something else. Pick the most user-friendly visual form that fits the request. The style rules below apply to every form. The examples at the end show two common forms. They are not the only forms.

Overrides
If the user asks for a different style in the conversation, the user wins.

Type
One family: Inter, weights 400, 500 and 600. It stands in for Apple's SF Pro, which cannot load on a public page. Fallback: -apple-system, Helvetica, Arial, sans-serif.
Load Inter from cdn.jsdelivr.net/npm/@fontsource/inter/.... The artifact sandbox allows that host.
Headlines use weight 600 with slightly tight letter spacing (about -0.02em). No serif fonts anywhere.

Tokens
--white: #fbfbfd;   /* soft background, e.g. slides */
--ink:   #1d1d1f;   /* main text */
--grey:  #6e6e73;   /* sub lines */
--soft:  #86868b;   /* eyebrows, captions, arrows */
--line:  #d2d2d7;   /* outlines, graph edges */
--panel: #f5f5f7;   /* table headers, code, cards */
--black: #000;      /* emphasis sections only */
--accent: #0071e3;  /* one accent only: highlights, active paths */

Layout
A lot of empty space. Content first, chrome last.
Cards are light grey panels (--panel) with rounded corners and no border. No heavy shadows.
Pills are fully rounded (border-radius: 999px).
Motion, if any, is subtle. No bouncing, no spinning.

Diagrams
Draw diagrams inline in SVG. Do not use images.
A graph must look organic. Place nodes at uneven angles and distances. Do not put nodes in straight rows. A step-by-step flow can be linear.
Main branches use darker lines. Outer leaves are smaller, lighter and grey.
Use the accent colour only for what the diagram is about, such as an active path or a feedback loop.
In a knowledge graph, the top concept is the root, for example Law. The model or agent is not a node. Show the agent walking the graph, for example as a moving dot along a highlighted path.

Content
When the artifact shares an idea to get feedback, keep it high level and short. Leave out fine detail such as dates, branches, and document names.
No kicker headings like "The idea in one sentence" or "The important part".
No filler phrases, such as "Each miss has a cause, not a vibe", "X is the demo, Y is the product", or "How knowledge compounds".
Numbers must be real and must state their base honestly. Write "54/56 → 55/55", not "54 → 55" when the total changed.
Do not name internal ids, run ids, or ref ids.

Voice
Plain, short sentences. Simple words. Write like a person, not a brochure.

Examples
Example: a scrolling page
Good for an explainer, a comparison, or a design for review.

White background (#fff). One left-aligned column, about 860px wide.
Title about 28px. Section headings about 17px, with a thin grey rule under them. Body 15px.
Plain tables with thin grey borders for comparisons. Lists for facts and questions.
Diagram boxes: white with a thin grey outline and about 8px radius. The one box that matters can have a dark outline.
Easy to scan: no big hero text, no black sections, no navigation.

Example: a slide deck
Good when the user asks for slides or a presentation.

Slides on --white. A black slide only for emphasis, at most one in three.
Content centred. One idea per slide: at most an eyebrow, one headline, one sub line, and one visual.
Title 64–140px. Headline 38–72px. Sub line 19–25px.
Cards use about 22px radius. Slides rise in over about 0.7s.
Split a long thought across slides. Do not shrink the text.
No presenter notes on the slides. Text on a slide shows up in a recording.
Navigation: a small counter at the top centre ("3 / 15"), page dots at the bottom centre with the active dot as a wider pill. Right arrow and Space go forward, left arrow goes back, and a click on the right or left half moves.
