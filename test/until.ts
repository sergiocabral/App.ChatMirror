export async function until(ready: () => unknown, what = 'the expected state') {
  for (let i = 0; !(await ready()); i++) {
    if (i > 600) throw Error('Waited too long for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
