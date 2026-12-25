# Which AI 4.0: a Chrome plugin with agents

A Chrome side panel that notices what you're doing and offers the right **agent** for it: for research papers, pictures, slides, YouTube lectures and trips, plus a general one. Each agent works in a loop, uses real tools, and shows every step.

**Demo video:** https://youtu.be/FpYfRD6252Y · **Logs of real runs:** [logs/](logs/)

- Assignment 1: rules that suggest an AI app for the page you're on.
- Assignment 2: an LLM (Gemini or Claude) that picks the task and writes the prompt. See [docs/README-week2.md](docs/README-week2.md).
- **Assignment 3 (this version): agents that do the work.** All new code is in [agent/](agent/).

## The agents and their tools

| Agent | Chosen when | Tools | What an LLM can't do alone |
|---|---|---|---|
| **Paper** | you're on arXiv, Nature, IEEE... | `read_page` `paper_facts` `find_papers` `calculate` | know today's citation counts or new papers |
| **Picture** | you pick a picture | `inspect_picture` `edit_picture` `calculate` | measure or edit a file |
| **Slides** | you're on an article or a document, or you type "slides" | `read_page` `make_slides` `check_slides` `calculate` | make a .pptx and prove its numbers are on the page |
| **Lecture** | you're on a YouTube video | `listen` `add_notes` `finish_notes` | follow a video as it plays |
| **Trip** | you're on a travel page, or you type "trip" | `read_page` `trip_route` `weather` `places_nearby` `calculate` | know real road distances and this week's weather |
| **General** | any other page | `live_ranking` `model_price` `calculate` `read_page` | know today's rankings and prices |

What you type wins over the page: type "make slides" on a paper and the Slides agent takes over. You can also click an agent yourself.

## How the loop works

```
Query 1 (task + page details)            -> LLM response -> tool call -> tool result
Query 2 (everything above)               -> LLM response -> tool call -> tool result
Query 3 (everything above)               -> LLM response -> final answer -> Chrome notification
```

- [agent/loop.js](agent/loop.js) keeps one `history` list. It only grows, and every query sends all of it.
- It uses the models' own tool calling: Gemini `functionCall` / `functionResponse`, Claude `tool_use` / `tool_result`.
- A tool error goes back to the model as a result, so the agent can fix its own call.
- It stops when the model answers without calling a tool, or after 12 queries (200 for a lecture).

## The 16 tools

All in [agent/tools.js](agent/tools.js). Each has a clear name, a description, and a schema with a description on every field. Input is checked against the schema before the tool runs.

| Tool | What it does | Example of its error message |
|---|---|---|
| `read_page` | text of the open page, in parts; full text for arXiv | "There is no part 9. This page has 3 parts, numbered 1 to 3." |
| `calculate` | exact arithmetic, and days between dates | "There is no function "avg". Available: sqrt, exp, ln, ..." |
| `paper_facts` | live citation counts (Semantic Scholar, or OpenAlex when it is busy) | "...Check the id, or try again with the exact title." |
| `find_papers` | papers on a topic, or papers citing a paper | "Give exactly one of topic or cited_paper. For example ..." |
| `inspect_picture` | size, file size, brightness, main colours | "There is no picture to work on. Ask the person to ..." |
| `edit_picture` | crop, resize, brightness, file size limit, new background behind a person | "700x900 can't fit in 50 KB and still look good: the smallest is 135.2 KB. Try a width of about 404 ..." |
| `make_slides` | a real PowerPoint file | "You haven't read the page yet, so the slides would be made up. Call read_page first ..." |
| `check_slides` | finds numbers that aren't on the page, and text that's too long | "There are no slides to check yet. Call make_slides first." |
| `listen` | waits for the next 2 minutes of the lecture, then returns what was said | "...Tell the person to turn on CC in the player ..." |
| `add_notes` | adds notes beside the video | "9:59 is outside what you have heard (0:02 to 2:04). Use a time from the captions." |
| `finish_notes` | summary, key terms, quiz and a file | "The lecture is still going. Call listen until lecture_over is true ..." |
| `trip_route` | road distance and driving time | "There is no road route between ... A stop may be on an island ..." |
| `weather` | forecast, or the same dates last year | "Forecasts only reach 2027-01-09. For 2027-03-01, call weather again with last_year true ..." |
| `places_nearby` | what is within 10 km | "Wikipedia has nothing within 10 km of ... Try the nearest larger town." |
| `live_ranking` | latest Arena ranking for one kind of work | "limit must be 1 to 15, not 50." |
| `model_price` | live API prices (OpenRouter) | "OpenRouter lists no model matching ... Close names: ..." |

The loop adds one more field, `reason`, to every tool. The model must say why it makes each call, and the panel shows it.

## Which tools the agent used for each example

Real runs on 26 Dec 2026 with Claude Haiku 5.5. Each log has the full conversation.

| Example | Tools the agent used | Queries | Log |
|---|---|---|---|
| **Lecture:** "Take short notes while I watch this lecture, in simple words." | `listen` `add_notes` `finish_notes` | 5 | [log](logs/lecture-agent.md) |
| **Slides:** "What are the main results? Work out how much better they are, in percent, than the best earlier method. and make slides" | `read_page` `calculate` `make_slides` `check_slides` | 7 | [log](logs/slides-agent.md) |
| **Picture:** "Make this a passport-style photo with a plain white background, 35:45, at least 600 px wide and under 50 KB." | `inspect_picture` `edit_picture` | 4 | [log](logs/picture-agent.md) |
| **Trip:** "Make a 3-day travel plan to this place from Bangalore, by car." | `read_page` `trip_route` `weather` `places_nearby` | 3 | [log](logs/trip-agent.md) |

What to look for in the logs:

- **Slides:** `check_slides` found a number that isn't in the paper (2.04). The agent corrected the slide, built the deck again and checked it again.
- **Lecture:** `add_notes` answered "Give 1 to 5 points, not 6." The agent shortened its note and saved it.
- **Picture:** it was a group photo, and the tool couldn't separate the people from the background. The agent still met the size limits (600 x 771 px, 49.9 KB) and said the background was not changed.
- **Trip:** the distance (641 km) comes from a road router. For the weather it used last year's figures, and said so.

The demo video shows other runs of the same four agents.

## Install

1. Download this repository and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the folder with `manifest.json` in it.
4. Open Which AI, click the gear, paste a [Gemini](https://aistudio.google.com/apikey) or [Claude](https://platform.claude.com/settings/keys) key, and save.

## Good to know

- **Privacy:** your key stays in Chrome. The agent sends your task and its tools' results (page text, for example) to the model you chose. The picture itself is never sent; even the background is changed on your computer, with Google MediaPipe (`lib/mediapipe`). Work sites ask first.
- **Lectures:** the agent reads YouTube's captions as they appear on screen, so the video needs captions, and both the video and the panel must stay open and visible. Nothing is downloaded from YouTube. The caption text goes to the model you chose.
- **Reading a page:** the first time on a site, Chrome asks you to allow it.
- **Trips:** driving distances leave out traffic. There is no train, flight, hotel or ticket data.
- **PDFs:** Chrome doesn't let extensions read its PDF viewer. arXiv papers work anyway, because the agent reads their web version.
- **Semantic Scholar** is free and sometimes busy. The tool waits, tries again, then uses OpenAlex. If both fail, it tells the model not to guess. The two services count citations differently, so each result names its source.
- `check_slides` checks that a number is on the page, not that it's used correctly. Read the slides before you present them.

## Tests

`node --test tests/*.test.js` runs 47 tests with stand-ins for the model and the websites, so it needs no key.

Trip data: [OpenStreetMap](https://www.openstreetmap.org/copyright) through OSRM, [Open-Meteo](https://open-meteo.com/) (CC BY 4.0), Wikipedia (CC BY-SA). Rankings: [Arena](https://arena.ai/leaderboard) dataset (CC BY 4.0). Slide files: [PptxGenJS](https://github.com/gitbrent/PptxGenJS) (MIT, in `lib/`).
