// Расшифровка одного голосового моделью на этом компьютере. Запускает voice.mjs, когда облако не ответило:
// отдельная программа закрывается и отдаёт всю память, которую заняла модель.
import { transcribeLocal } from './voice.mjs';

const done = (r) => process.stdout.write(`\n${JSON.stringify(r)}`, () => process.exit(0));
try { done({ ok: true, ...(await transcribeLocal(process.argv[2])) }); } catch (e) { done({ ok: false, error: e.message }); }
