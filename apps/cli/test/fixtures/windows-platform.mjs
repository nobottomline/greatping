import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

// A process that believes it runs on Windows. The tool that repairs a folder's
// access rules is the PowerShell under SystemRoot, a script the test wrote.
Object.defineProperty(process, 'platform', { value: 'win32' });
os.platform = () => 'win32';
syncBuiltinESMExports();
