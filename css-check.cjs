const fs = require('fs');
const s = fs.readFileSync('src/renderer/src/styles.css','utf8');
const lines = s.split(String.fromCharCode(10));
let o = 0, p = 0;
lines.forEach(l => {
  o += (l.split('{').length - 1);
  o -= (l.split('}').length - 1);
  p += (l.split('(').length - 1);
  p -= (l.split(')').length - 1);
});
if (o !== 0 || p !== 0) {
  console.error('CSS UNBALANCED brace=' + o + ' paren=' + p);
  process.exit(1);
}
console.log('CSS OK brace=0 paren=0');
