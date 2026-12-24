import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../events/types.js';
import {
  deploymentConfig, folderNames, folderOf, pointer, projectOf, renderIndexes, renderSession, safeName, sessionTags, toolsText, turnTitle,
  type StoreSession,
  renderNote, renderNotes, noteTags, type StoreNote,
} from './render.js';
import { storeTurns } from './source.js';

const BASE = 'http://layman.example:8880';
const T0 = Date.UTC(2026, 10, 2, 9, 14, 3);

let seq = 0;
function ev(type: TimelineEvent['type'], at: number, data: TimelineEvent['data'], id = `e${++seq}`): TimelineEvent {
  return { id, type, timestamp: T0 + at, sessionId: 's1', agentType: 'pi', data };
}

function session(over: Partial<StoreSession> = {}): StoreSession {
  return {
    id: 's1', name: 'Garden notes', harness: 'pi', project: 'layman', folder: '~/projects/layman', host: '',
    started: T0, lastActive: T0 + 60_000, turns: [], ...over,
  };
}

describe('turns from events', () => {
  it('takes the turn rule\'s answer, the other messages that said something, and the tool calls', () => {
    const turns = storeTurns([
      ev('user_prompt', 0, { prompt: 'How often should I water tomatoes?' }, 'p1'),
      ev('agent_response', 1, { prompt: 'Let me check the notes.' }),
      ev('agent_response', 2, { prompt: '', thinking: 'reasoning only' }),
      ev('tool_call_completed', 3, { toolName: 'Read', toolInput: { file_path: '/home/me/garden/notes/tomatoes.md' } }),
      ev('tool_call_completed', 4, { toolName: 'Bash', toolInput: { command: 'grep -r water .', description: 'Search notes' } }),
      ev('tool_call_completed', 5, { toolName: 'Bash', toolInput: { command: 'grep -r mulch .', description: 'Search notes' } }),
      ev('agent_response', 6, { prompt: 'Two to three times a week.' }),
    ]);
    expect(turns).toEqual([{
      id: 'p1', n: 1, at: T0, prompt: 'How often should I water tomatoes?', response: 'Two to three times a week.',
      interim: ['Let me check the notes.'],
      tools: [
        { name: 'Read', label: 'notes/tomatoes.md' },
        { name: 'Bash', label: 'Search notes' },
        { name: 'Bash', label: 'Search notes' },
      ],
    }]);
    expect(toolsText(turns[0])).toBe('- Read: notes/tomatoes.md\n- Bash: Search notes ×2\n');
  });

  it('a task notification opens no turn, and a duplicate prompt joins the open one', () => {
    const turns = storeTurns([
      ev('user_prompt', 0, { prompt: 'first' }, 'p1'),
      ev('user_prompt', 100, { prompt: 'first' }, 'p1-dup'),
      ev('agent_response', 200, { prompt: 'one' }),
      ev('user_prompt', 5000, { prompt: '<task-notification>\n<task-id>x</task-id>\n</task-notification>' }),
      ev('agent_response', 5100, { prompt: 'background done' }),
    ]);
    expect(turns.map((t) => [t.id, t.response, t.interim])).toEqual([['p1', 'background done', ['one']]]);
  });
});

describe('names, pointers and titles', () => {
  it('keeps a plain id, and makes any other safe and distinct', () => {
    expect(safeName('3f2a-b_c.d')).toBe('3f2a-b_c.d');
    expect(safeName('a/b')).toMatch(/^a_b-[0-9a-f]{8}$/);
    expect(safeName('a:b')).toMatch(/^a_b-[0-9a-f]{8}$/);
    expect(safeName('a/b')).not.toBe(safeName('a:b'));
    expect(safeName('.layman')).toMatch(/^_layman-[0-9a-f]{8}$/);
    expect(safeName('index')).toMatch(/^index-[0-9a-f]{8}$/);
    // Capitals take the hashed form, so ids differing only in case never share a file on a case-insensitive disk.
    expect(safeName('ses_2ec0PPYS')).toMatch(/^ses_2ec0PPYS-[0-9a-f]{8}$/);
    expect(safeName('ses_2ec0PPYS').toLowerCase()).not.toBe(safeName('ses_2ec0ppys').toLowerCase());
    expect(safeName('x'.repeat(121))).toMatch(/^x{100}-[0-9a-f]{8}$/);
  });

  it('escapes ~ and / in a pointer segment', () => {
    expect(pointer('turns', 'a/b~c', 'text')).toBe('/turns/a~1b~0c/text');
  });

  it('titles a turn by its first line that says something, cut at 80', () => {
    expect(turnTitle('\n\n  Water?  \nmore')).toBe('Water?');
    expect(turnTitle('')).toBe('(empty prompt)');
    const long = 'w'.repeat(100);
    expect(turnTitle(long)).toBe('w'.repeat(79) + '…');
    expect(Array.from(turnTitle(long))).toHaveLength(80);
  });
});

describe('the working folder', () => {
  it('is relative to the home folder, written ~/…', () => {
    expect(folderOf('~/infra/alpha')).toBe('~/infra/alpha');
    expect(folderOf('/Users/alice/infra/alpha')).toBe('~/infra/alpha');
    expect(folderOf('/home/alice/infra/beta/')).toBe('~/infra/beta');
    expect(folderOf('C:\\Users\\alice\\infra\\alpha')).toBe('~/infra/alpha');
    expect(folderOf('C:/Users/alice/infra')).toBe('~/infra');
    expect(folderOf('c:\\users\\alice\\infra')).toBe('~/infra');
    // What the PII filter leaves of a home folder whose name holds a space, and a shell's ~name.
    expect(folderOf('~ Lee/infra/alpha')).toBe('~/infra/alpha');
    expect(folderOf('~alice/infra')).toBe('~/infra');
    expect(folderOf('~ Lee')).toBe('');
  });

  it('keeps a folder outside home as recorded, with / for separators and no trailing one', () => {
    expect(folderOf('/work')).toBe('/work');
    expect(folderOf('/srv/infra//alpha/')).toBe('/srv/infra/alpha');
    expect(folderOf('D:\\infra\\alpha\\')).toBe('D:/infra/alpha');
    // A name that only starts like a home folder's is not one, nor is macOS's shared folder.
    expect(folderOf('/Usersx/alice/a')).toBe('/Usersx/alice/a');
    expect(folderOf('/Users/Shared/infra')).toBe('/Users/Shared/infra');
    // A UNC path stays one.
    expect(folderOf('\\\\server\\share\\infra')).toBe('//server/share/infra');
  });

  it('is empty when it says nothing: unknown, the home folder, a root', () => {
    for (const cwd of ['', '  ', '~', '~/', '/Users/alice', '/home/alice/', 'C:\\Users\\alice', '/', 'C:\\']) expect(folderOf(cwd)).toBe('');
  });

  it('names its folders in order, without ~ or a drive, the last 8 at most', () => {
    expect(folderNames('~/infra/alpha')).toEqual(['infra', 'alpha']);
    expect(folderNames('D:/infra/alpha')).toEqual(['infra', 'alpha']);
    expect(folderNames('~/a/b/c/d/e/f/g/h/i/j')).toEqual(['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
    expect(folderNames('')).toEqual([]);
  });

  it('gives the project as its last part, so a home folder never names a project', () => {
    expect(projectOf('~/infra/alpha')).toBe('alpha');
    expect(projectOf('/Users/alice')).toBe('');
    expect(projectOf('C:\\Users\\alice\\code\\site\\')).toBe('site');
    expect(projectOf('/work')).toBe('work');
  });

  it('adds its names to the tags once, after the harness, project and host, as recorded', () => {
    expect(sessionTags({ harness: 'pi', project: 'alpha', host: 'beta', folder: '~/infra/alpha' })).toEqual(['pi', 'alpha', 'beta', 'infra']);
    expect(sessionTags({ harness: 'pi', project: 'x', host: '', folder: '~/Infra/x/infra' })).toEqual(['pi', 'x', 'Infra', 'infra']);
    expect(sessionTags({ harness: 'pi', project: '', host: '', folder: '' })).toEqual(['pi']);
  });

  it('a folder name with a space, a dot, a quote or another script is a YAML-safe tag', () => {
    const odd = renderSession(session({ folder: '~/my notes/v1.2/"q"/café/東京', project: '東京', turns: [{ id: 'p1', n: 1, at: T0, prompt: 'q', response: 'a', interim: [], tools: [] }] }), BASE);
    const text = odd.files.get('sessions/s1.md')!;
    expect(text).toContain('tags: ["pi", "東京", "my notes", "v1.2", "\\"q\\"", "café"]');
    expect(text).toContain('folder: "~/my notes/v1.2/\\"q\\"/café/東京"');
    expect(odd.files.get('turns/s1/p1.md')).toContain('tags: ["pi", "東京", "my notes", "v1.2", "\\"q\\"", "café"]');
  });
});

describe('a session\'s files', () => {
  const garden = session({
    turns: [
      {
        id: 'p1', n: 1, at: T0, prompt: 'key: "value" # not a comment\nsecond line',
        response: '# Heading\n\n```yaml\na: 1\n```\n\n---\n\nSee the note.[^1]\n\n[^1]: The note.',
        interim: ['Looking.'], tools: [{ name: 'Read', label: 'notes/tomatoes.md' }],
      },
      { id: 'p/2~x', n: 2, at: T0 + 30_000, prompt: "- it's a list?", response: '', interim: [], tools: [] },
    ],
  });
  const { files, entry } = renderSession(garden, BASE);

  it('writes exactly these files', () => {
    expect([...files.keys()].sort()).toEqual([
      'interim/s1/index.md',
      'interim/s1/p1.md',
      'sessions/s1.md',
      'snapshots/s1.json',
      'tools/s1/index.md',
      'tools/s1/p1.md',
      `turns/s1/${safeName('p/2~x')}.md`,
      'turns/s1/index.md',
      'turns/s1/p1.md',
    ].sort());
    expect(entry).toEqual({
      dir: 's1', title: 'Garden notes', description: 'pi · layman · 2 turns from 2026-11-02',
      turns: [
        { id: 'p1', file: 'p1', at: T0, title: 'key: "value" # not a comment', interim: true, tools: true },
        { id: 'p/2~x', file: safeName('p/2~x'), at: T0 + 30_000, title: "- it's a list?", interim: false, tools: false },
      ],
    });
  });

  it('the snapshot is the source of every fact', () => {
    expect(files.get('snapshots/s1.json')).toMatchInlineSnapshot(`
      "{
       "v": 1,
       "session": {
        "id": "s1",
        "name": "Garden notes",
        "harness": "pi",
        "project": "layman",
        "folder": "~/projects/layman",
        "host": "",
        "started": "2026-11-02T09:14:03.000Z",
        "last_active": "2026-11-02T09:15:03.000Z",
        "turns": 2
       },
       "turns": {
        "p1": {
         "n": 1,
         "at": "2026-11-02T09:14:03.000Z",
         "text": "## Prompt\\n\\nkey: \\"value\\" # not a comment\\nsecond line\\n\\n## Response\\n\\n# Heading\\n\\n\`\`\`yaml\\na: 1\\n\`\`\`\\n\\n---\\n\\nSee the note.[^1]\\n\\n[^1]: The note.\\n",
         "interim": "Looking.\\n",
         "tools": "- Read: notes/tomatoes.md\\n"
        },
        "p/2~x": {
         "n": 2,
         "at": "2026-11-02T09:14:33.000Z",
         "text": "## Prompt\\n\\n- it's a list?\\n\\n## Response\\n\\n_No response recorded._\\n"
        }
       }
      }
      "
    `);
  });

  it('a turn concept: YAML-safe frontmatter, then the snapshot text byte for byte', () => {
    expect(files.get('turns/s1/p1.md')).toMatchInlineSnapshot(`
      "---
      type: Turn
      title: "key: \\"value\\" # not a comment"
      description: "pi · layman · turn 1 of session Garden notes"
      resource: "http://layman.example:8880/s/s1/t/p1"
      tags: ["pi", "layman", "projects"]
      timestamp: "2026-11-02T09:14:03.000Z"
      layman: { session: "s1", turn: "p1", n: 1 }
      sources:
        - { id: record, resource: "snapshots/s1.json", title: "Layman's record of this session" }
      x-silica:
        v: 1
        sources:
          record: { kind: file, path: "snapshots/s1.json" }
        facts:
          - { id: turn, at: { body: true }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/turns/p1/text" } }
      ---

      ## Prompt

      key: "value" # not a comment
      second line

      ## Response

      # Heading

      \`\`\`yaml
      a: 1
      \`\`\`

      ---

      See the note.[^1]

      [^1]: The note.
      "
    `);
    const snapshot = JSON.parse(files.get('snapshots/s1.json')!);
    const text = files.get('turns/s1/p1.md')!;
    expect(text.slice(text.indexOf('\n---\n\n') + 6)).toBe(snapshot.turns.p1.text);
  });

  it('a turn with no response says so, and its pointer escapes the id', () => {
    const text = files.get(`turns/s1/${safeName('p/2~x')}.md`)!;
    expect(text).toContain('pointer: "/turns/p~12~0x/text"');
    expect(text).toContain('title: "- it\'s a list?"');
    expect(text.endsWith("## Prompt\n\n- it's a list?\n\n## Response\n\n_No response recorded._\n")).toBe(true);
  });

  it('messages and tools are concepts of their own', () => {
    expect(files.get('interim/s1/p1.md')).toMatchInlineSnapshot(`
      "---
      type: Turn messages
      title: "Messages: key: \\"value\\" # not a comment"
      description: "pi · layman · turn 1 of session Garden notes"
      resource: "http://layman.example:8880/s/s1/t/p1"
      tags: ["pi", "layman", "projects"]
      timestamp: "2026-11-02T09:14:03.000Z"
      layman: { session: "s1", turn: "p1", n: 1 }
      sources:
        - { id: record, resource: "snapshots/s1.json", title: "Layman's record of this session" }
      x-silica:
        v: 1
        sources:
          record: { kind: file, path: "snapshots/s1.json" }
        facts:
          - { id: interim, at: { body: true }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/turns/p1/interim" } }
      ---

      Looking.
      "
    `);
    expect(files.get('tools/s1/p1.md')!.endsWith('---\n\n- Read: notes/tomatoes.md\n')).toBe(true);
  });

  it('the session concept: its fields as facts, and a link per turn', () => {
    expect(files.get('sessions/s1.md')).toMatchInlineSnapshot(`
      "---
      type: Session
      title: "Garden notes"
      description: "pi · layman · 2 turns from 2026-11-02"
      resource: "http://layman.example:8880/s/s1"
      tags: ["pi", "layman", "projects"]
      harness: "pi"
      project: "layman"
      folder: "~/projects/layman"
      started: "2026-11-02T09:14:03.000Z"
      last_active: "2026-11-02T09:15:03.000Z"
      turns: 2
      layman: { session: "s1" }
      sources:
        - { id: record, resource: "snapshots/s1.json", title: "Layman's record of this session" }
      x-silica:
        v: 1
        sources:
          record: { kind: file, path: "snapshots/s1.json" }
        facts:
          - { id: harness, at: { field: harness }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/harness" } }
          - { id: project, at: { field: project }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/project" } }
          - { id: folder, at: { field: folder }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/folder" } }
          - { id: started, at: { field: started }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/started" } }
          - { id: last-active, at: { field: last_active }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/last_active" } }
          - { id: turns, at: { field: turns }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/session/turns" } }
      ---

      # Turns

      * [key: "value" # not a comment](/turns/s1/p1.md)
      * [- it's a list?](/turns/s1/p_2_x-9c5ff856.md)
      "
    `);
  });

  it('a turn id like __proto__ is kept in the snapshot', () => {
    const odd = renderSession(session({ turns: [{ id: '__proto__', n: 1, at: T0, prompt: 'q', response: 'a', interim: [], tools: [] }] }), BASE);
    expect(Object.keys(JSON.parse(odd.files.get('snapshots/s1.json')!).turns)).toEqual(['__proto__']);
  });

  it('a session with no turn puts nothing in the store', () => {
    expect(renderSession(session({ id: 's0' }), BASE).files.size).toBe(0);
  });

  it('an unnamed, remote session is titled by its harness and id and tagged with its host', () => {
    const remote = renderSession(session({ id: 'abcdef0123456789', name: '', host: 'Odyssey', turns: garden.turns.slice(1) }), BASE);
    expect(remote.entry.title).toBe('pi session abcdef01');
    expect(remote.files.get('sessions/abcdef0123456789.md')).toContain('tags: ["pi", "layman", "Odyssey", "projects"]');
    expect(remote.files.get(`turns/abcdef0123456789/${safeName('p/2~x')}.md`)).toContain(
      'description: "pi · layman · on Odyssey · turn 2 of pi session abcdef01"',
    );
  });
});

describe('the store\'s indexes', () => {
  it('lists the folders that hold something, and each session once', () => {
    const a = renderSession(session({ id: 'b', name: 'B [x]', turns: [{ id: 'p', n: 1, at: T0, prompt: 'q', response: 'a', interim: [], tools: [] }] }), BASE);
    const b = renderSession(session({ id: 'a', name: 'A', turns: [{ id: 'p', n: 1, at: T0, prompt: 'q', response: 'a', interim: ['m'], tools: [] }] }), BASE);
    const empty = renderSession(session({ id: 'c' }), BASE);
    const files = renderIndexes([a.entry, b.entry, empty.entry]);
    expect(Object.fromEntries(files)).toMatchInlineSnapshot(`
      {
        "index.md": "---
      okf_version: "0.2"
      ---

      # Subdirectories

      * [Sessions](sessions/) - One concept per recorded session
      * [Turns](turns/) - Each turn's prompt and final answer
      * [Messages](interim/) - The agent's interim messages, per turn
      ",
        "interim/index.md": "# Subdirectories

      * [A](a/) - pi · layman · 1 turn from 2026-11-02
      ",
        "sessions/index.md": "# Concepts

      * [A](a.md) - pi · layman · 1 turn from 2026-11-02
      * [B \\[x\\]](b.md) - pi · layman · 1 turn from 2026-11-02
      ",
        "turns/index.md": "# Subdirectories

      * [A](a/) - pi · layman · 1 turn from 2026-11-02
      * [B \\[x\\]](b/) - pi · layman · 1 turn from 2026-11-02
      ",
      }
    `);
  });

  it('a store of no sessions has only its root index', () => {
    expect([...renderIndexes([]).keys()]).toEqual(['index.md']);
  });
});

describe('the deployment file', () => {
  it('names the store and Silica\'s state folder', () => {
    expect(deploymentConfig('store')).toMatchInlineSnapshot(`
      "# Written by Layman. Start Silica with: silica mcp --http --max-output 2000000 --config <this file>
      stores:
        - { id: layman, path: "store" }
      state: state
      server: { port: 8787 }
      deadlineMs: 20000
      "
    `);
  });

  it('names the token variable, never a token, when one is to be required', () => {
    const text = deploymentConfig('store', 'LAYMAN_SILICA_TOKEN');
    expect(text).toContain('server: { port: 8787, tokens: [{ label: layman, env: LAYMAN_SILICA_TOKEN }] }\n');
    // Its comment no longer offers the native command, which would start without the token.
    expect(text.split('\n')[0]).toBe("# Written by Layman. Silica's container beside Layman starts with it (docker-compose.silica.yml), the token in LAYMAN_SILICA_TOKEN");
  });
});

describe('notes', () => {
  const note = (over: Partial<StoreNote> = {}): StoreNote => ({
    id: 'n-1', text: 'The machines on the network are the sessions under ~/infra/.', updatedAt: Date.UTC(2026, 11, 1, 9, 30, 15, 250), queryId: null, ...over,
  });

  it('renders a note as one attested fact, the person\'s word until its end, in whole seconds', () => {
    expect(renderNote(note(), 'http://layman.example:8880', 365)).toBe(`---
type: Note
title: "The machines on the network are the sessions under ~/infra/."
tags: ["note", "machines", "network", "sessions", "infra"]
layman: { note: "n-1", query: null }
sources:
  - { id: said, resource: "http://layman.example:8880/", title: "Written in Layman's Settings" }
x-silica:
  v: 1
  sources:
    said: { kind: attested }
  facts:
    - { id: note, at: { body: true }, source: said, mode: attested, attest: { by: "human:layman-user", at: "2026-12-01T09:30:15Z", expires: "2027-12-01T09:30:15Z" } }
---

The machines on the network are the sessions under ~/infra/.
`);
  });

  it('names the conversation it was said in as its source', () => {
    const text = renderNote(note({ queryId: 'q-42', text: 'Beta was retired in March.\nIt ran the old build.' }), 'http://layman.example:8880', 30);
    expect(text).toContain('title: "Beta was retired in March."\n');
    expect(text).toContain('layman: { note: "n-1", query: "q-42" }\n');
    expect(text).toContain('sources:\n  - { id: said, resource: "http://layman.example:8880/k/q-42", title: "Said in this conversation" }\n');
    expect(text).toContain('expires: "2026-12-31T09:30:15Z"');
    expect(text.endsWith('\n\nBeta was retired in March.\nIt ran the old build.\n')).toBe(true);
  });

  it('tags a note with its title\'s words but common ones, in Silica\'s tag form, at most 8 with `note`', () => {
    expect(noteTags('The build for alpha and beta runs at night')).toEqual(['note', 'build', 'alpha', 'beta', 'runs', 'night']);
    expect(noteTags('Alpha, ALPHA: alpha!')).toEqual(['note', 'alpha']);
    expect(noteTags('one two three four five six seven eight nine ten eleven')).toEqual(['note', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']);
    // Silica's form: letters and digits first; a word it would refuse (an accent) is left out, not sent.
    expect(noteTags('café v1.2 _x ~/infra/alpha')).toEqual(['note', 'v1', 'infra', 'alpha']);
  });

  it('lists the notes in their folder\'s index and adds the folder to the root only when there are some', () => {
    const files = renderNotes([note(), note({ id: 'n-2', text: 'Beta [old] was retired.' })], 'http://x', 365);
    expect([...files.keys()]).toEqual(['notes/n-1.md', 'notes/n-2.md', 'notes/index.md']);
    expect(files.get('notes/index.md')).toBe('# Concepts\n\n* [The machines on the network are the sessions under ~/infra/.](n-1.md)\n* [Beta \\[old\\] was retired.](n-2.md)\n');
    expect(renderNotes([], 'http://x', 365).size).toBe(0);
    expect(renderIndexes([], true).get('index.md')).toContain('* [Notes](notes/) - What the person taught Layman: their word, not a record\n');
    expect(renderIndexes([]).get('index.md')).not.toContain('Notes');
  });
});
