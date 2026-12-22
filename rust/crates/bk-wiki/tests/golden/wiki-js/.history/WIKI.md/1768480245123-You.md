# How this wiki works

This wiki is what the team knows about its goals, its projects and the way it works. People and bots both read it, and both keep it current. Write a fact down once, on the page where it belongs, and link to it from everywhere else.

## Sections

Each section is a folder. Add, rename or remove sections as the work changes, and update this list when you do.

- **Goals** (`goals/`): one page per outcome the team is working toward. Each goal links to the projects that serve it.
- **Projects** (`projects/`): one page per piece of work. Each project links to its goals and people, and records status, decisions and next steps.
- **People** (`people/`): contacts and stakeholders. Each person links to the projects they are part of.
- **Meetings** (`meetings/`): notes from one meeting per page, named by date, such as `2026-03-14-planning-call.md`. Each links to the project and the people who were there.
- **Playbooks** (`playbooks/`): how the team does recurring work.

A section's `_template.md` is the outline a new page in it starts from. Change a template to change how new pages look. A line in italics in a template is a prompt: replace it.

## Rules for every page

1. Start with a `# Title`, then one sentence that says what the page is about. The catalog shows that sentence.
2. Link related pages with Markdown links. A project links to its goals and people. A goal links to the projects that serve it. A meeting links to everyone and everything it was about. The wiki shows each page's links in both directions. Write a link's path from the top of the wiki, as in `[Website](projects/website.md)`; when the page is saved the path becomes relative (`../projects/website.md`), so the files also work in other Markdown apps.
3. Give dates for facts that change, and say where a fact came from. Mark anything uncertain as an open question.
4. Update a page in place. When a fact changes, replace it and note the date; don't add a second page for the same thing.
5. Keep pages short. When a section of a page grows large, give it its own page and link to it.

## How bots keep the wiki healthy

- **Look it up first.** For a question about a goal, a project or a person, search the wiki or read `index.md`, which lists every page with a one-line summary.
- **Write down what lasts.** When the person shares a decision, a status, a contact or a commitment, put it on the right page and add the links. Say what you changed.
- **File new material.** For a document, an email or meeting notes: write a meeting or project page with the key points, then update every goal, project and person page it touches.
- **Tidy when asked.** Look for pages that disagree, facts that are out of date, pages nothing links to, and names mentioned often that have no page yet. Report what you find and fix what is clear.
- **Shape the structure.** Add a section when a new kind of page keeps appearing. Change this guide in the same edit, so the next reader knows.

`index.md` and `log.md` are kept by Botkins. Don't edit them.
