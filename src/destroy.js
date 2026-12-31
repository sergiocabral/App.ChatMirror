import { incomplete } from './system.js';

import('./interfaces/destroy.ts').then(({ run }) => run(), incomplete);
