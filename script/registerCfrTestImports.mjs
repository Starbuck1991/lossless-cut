// The application resolves emitted .js imports through Vite. The smoke test
// runs TypeScript directly with Node, so resolve this shared source module.
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../common/cfrCutPlan.js' && context.parentURL?.endsWith('/src/main/cfrPcmExport.ts')) {
      return nextResolve('../common/cfrCutPlan.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
