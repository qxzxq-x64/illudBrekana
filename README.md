# illudBrekana

*Latin* illud *"that" + Proto-Germanic* \*brekaną *"to break": it grinds lectures into questions. Formerly Study Pipeline; the plugin id and folder are still `study-pipeline`, so settings and drill links keep working.*

An Obsidian plugin that turns a Moodle course into study material inside your vault:

**Moodle → files → per-slide notes → canvases → weekly canvases → question bank → offline drill → semantic search**

- **Moodle tab.** Moodle opens in a tab inside Obsidian. Sign in once, choose your courses, and one button downloads every new file.
- **Gemini reading.** The free Gemini API reads lectures (PDF, PPTX, DOCX) and writes clean notes for each slide. Formulas are kept as LaTeX.
- **Canvases.** You get one *Lectures* canvas and one *Practice* canvas per course, built from slide images and Gemini's notes. Each note is sized to fit its content, measured with Obsidian's own rendering and your current font and theme.
- **Weeks.** Each course canvas is split into one canvas per week. Gemini names the weeks that have no topic.
- **Questions and drill.** Gemini writes multiple-choice test questions for every week. They are collected into a modular question bank and an offline drill (a single HTML file). Each question links back to the exact sentence it came from, and formulas are rendered.
- **Questions from your mistakes.** From the drill, ask Gemini for new questions on what you got wrong or on any topic, from the lectures or beyond them. A second request solves them without seeing the answers, and mismatches are dropped. Questions beyond the lectures have no source in the course, so trust them less.
- **Blanks and step order.** Besides multiple choice, the drill has tasks that hide parts of an algorithm, formula or program, and tasks that ask for the steps of a procedure in the right order.
- **Russian and English.** The drill has a language switch. Gemini translates the questions (formulas and code must stay identical), and the original is one click away. A subject opts out with `"translate": false` in its `_subject.json`.
- **Own questions.** Add questions from your notes, a textbook or a problem sheet, by hand or from a photo. Gemini reads the photo (it is sent to Google; the plugin does not keep it); without a key or a connection the OCR of Windows reads it on your computer. Clearly read questions go straight on to solving; you correct only the unclear ones. Gemini solves each question twice; if the answers agree, the question goes to the drill with an explanation, otherwise you mark the answer. All of this is a section of the main illudBrekana tab. It does not show Gemini's answer: you see it in the drill after answering.
- **Semantic search.** A local index built with [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3) covers all the materials. It works across Russian and English and needs no API. You can *Ask Gemini* a question: Gemini calls the search as a tool and answers with links to the sources.
- **Free-tier aware.** One queue spreads the work across the models in the free tier, keeping each model's per-minute and per-day limits. When everything is used up, it waits for the daily reset at midnight Pacific time.

Desktop only. It uses Node, Python and an Electron webview.

## Install

The plugin needs more than `main.js`, `manifest.json` and `styles.css`: it also uses the Python engine, the prompts and the helper scripts. So install it by copying the whole folder, not from the community plugin browser.

1. Clone the repository into your vault's plugin folder (update later with `git pull`):
   ```
   git clone https://github.com/qxzxq-x64/illudBrekana "<your vault>/.obsidian/plugins/study-pipeline"
   ```
   Or download the ZIP from GitHub and unpack it into that folder.
2. In Obsidian, go to **Settings → Community plugins** and enable **illudBrekana**.
3. In **Settings → illudBrekana → Setup**:
   - **Moodle URL:** enter your Moodle address.
   - **Python:** a Python 3.11+ executable. Click **Install packages**, which installs the packages in `requirements.txt`, then **Check**.
   - **Local embedding model:** click **Install**. This creates `~/.study-pipeline/venv` with torch and sentence-transformers and downloads bge-m3 (about 2.3 GB). It uses CUDA when a supported GPU is present and the CPU otherwise.
4. For rendered formulas in the drill, install [Node.js](https://nodejs.org/) and run `npm install --prefix renderer/js` in the plugin folder. Without it the drill shows formulas as LaTeX text.
5. In **Gemini**, paste an API key from [aistudio.google.com](https://aistudio.google.com/) → *Get API key* and click **Test**.

## Use

Open the panel with the command **illudBrekana: Open panel**.

1. Click **Open Moodle tab** and sign in.
2. Click **List courses** and tick the courses you want.
3. Click **Sync selected & run everything**.

That's all. New files are downloaded and extracted, queued for Gemini, and built into canvases; then every note's height is measured in Obsidian and the canvases are re-laid out, the weeks are split, the drill is rebuilt and the search index is updated. As Gemini finishes each course, the course is rebuilt again on its own, its questions are generated, and the drill is refreshed. Run the sync again whenever new material is posted.

Each step can also be run by hand from **Settings → illudBrekana → Steps**. All automatic behaviour can be switched off under **Automation**.

**Search / ask** opens semantic search over all the materials. Each result can open the source PDF at the right page, jump to the note in its canvas, or copy a link.

## Where things go in the vault

| Path | What |
|---|---|
| `<Course>/` | Downloaded files and the `<Course> — Lectures/Practice.canvas` files |
| `Weeks/` | One canvas per course and week |
| `_bank/` | Question bank modules (JSON) |
| `Drill*.html` | Offline drill |
| `Q&A/` | Answers you saved from *Ask Gemini* |
| `.moodlecanvas/` | State: manifest, extraction, Gemini queue and results, search index |
| `_canvas-heights.json` | Measured note heights |

## Privacy

- Your Moodle session stays in Obsidian's webview. Files are downloaded into your vault.
- Lecture files and texts, and the drill mistakes or topics you ask new questions about, are sent to the Gemini API, and only when you have entered an API key. The free tier of the Gemini API may use submitted content to improve Google's products. Do not enable Gemini for material you are not allowed to share.
- Search embeddings are computed locally. The search server listens on `127.0.0.1` only.
- The API key is stored in the plugin's `data.json` inside your vault. `.gitignore` excludes that file.

## Layout of this repository

```
main.js            plugin: panel, Moodle tab, Gemini queue, tasks, settings
search.js          search index and view, Ask Gemini (function calling)
source.js          opens the exact place a drill question came from
crawler.js         runs inside the Moodle page: course list, crawl, file download
export-canvas.js   "Export current canvas to PNG" (tile export with verified frames)
prompts/*.json     stable prompt templates and JSON schemas for every Gemini job
engine/run.py      Python engine CLI (links, extract, aiprep, build, split, drill, locate, vet, chunks, embed, serve, search, deps)
renderer/js        LaTeX to SVG for the drill (MathJax)
engine/studyengine extraction, canvas builder, week split, question bank and drill, embeddings
```

## License

Public domain ([The Unlicense](LICENSE)): use, copy, modify and distribute it for any purpose, without asking and without attribution.
