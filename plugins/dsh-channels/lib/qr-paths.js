import path from 'node:path';
import os from 'node:os';
const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
export const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
export const STATE_DIR = path.join(DSH_HOME, 'surfcore');
export const BILI_DIR = path.join(STATE_DIR, 'bili');
export const BILI_CRED = path.join(BILI_DIR, 'credentials.json');
export const OWNER_BILI_CRED = path.join(BILI_DIR, 'owner-credentials.json');
export const BILI_CONFIG = process.env.SURFCORE_BILI_CONFIG ? process.env.SURFCORE_BILI_CONFIG : path.join(STATE_DIR, 'bili.config.json');