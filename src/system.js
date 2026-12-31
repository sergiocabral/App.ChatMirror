// Runs before anything else loads. It is plain JavaScript, written for very old versions of Node.js too, so that
// everyone gets as far as reading why ChatMirror does not start and what to do.
import { readFileSync, writeSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const folder = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { engines } = JSON.parse(readFileSync(resolve(folder, 'package.json'), 'utf8'));
const node = 'Node.js ' + /\d+/.exec(engines.node)[0];
const download = 'https://nodejs.org/en/download';

function refusal() {
  if (process.platform === 'win32')
    return `ChatMirror does not run on Windows.

Why: it protects your logins and messages with Linux file permissions,
which Windows does not have.

What to do: run it in Ubuntu, inside Windows.
  1. In PowerShell:  wsl --install -d Ubuntu
  2. Open Ubuntu and install ${node}:  ${download}
  3. In Ubuntu, clone it again and start:
       git clone https://github.com/sergiocabral/App.ChatMirror.git
       cd App.ChatMirror && npm install && npm start

You can delete this folder: ${folder}`;
  if (process.platform !== 'linux' && process.platform !== 'darwin')
    return `ChatMirror does not run on this system (${process.platform}).

Why: it is made for Linux.

What to do: run it on a computer, a server or a virtual machine with Linux.`;
  // Without this, Node.js cannot even read the program.
  if (!process.features.typescript)
    return `ChatMirror does not run on this version of Node.js.

Why: it needs ${node} and this is ${process.version}.

What to do: install ${node} from ${download}
Then run npm install and npm start again in this folder.`;
}

const reason = refusal();
if (reason) {
  writeSync(2, '\n' + reason + '\n\n');
  process.exit(2);
}
