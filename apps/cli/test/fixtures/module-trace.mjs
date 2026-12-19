import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Records every specifier the process resolves, `import` and `require` alike,
// so a test can say which dependencies a command really loaded.
registerHooks({
  resolve(specifier, context, next) {
    if (process.env.GREATPING_TEST_TRACE)
      appendFileSync(process.env.GREATPING_TEST_TRACE, `${specifier}\n`);
    return next(specifier, context);
  },
});
