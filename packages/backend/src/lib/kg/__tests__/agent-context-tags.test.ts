import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';

describe('scrubAgentFraming', () => {
  it.each([
    ['a redirect', 'npm test 2>&1 | tail -20'],
    ['an arrow function', 'const add = (a, b) => a + b;'],
    ['a comparison', 'keep it when a >= b'],
    ['a less-than with spaces', 'retry while a < b'],
    ['a less-than before a digit', 'only when count <3'],
    ['a less-or-equal', 'stop when a <= b'],
    ['a heredoc', 'cat > notes.txt <<EOF\nhello\nEOF'],
    ['a heredoc at the end', 'cat <<EOF'],
    ['a quoted heredoc', "cat <<'EOF'"],
    ['a double-quoted heredoc', 'cat <<"END"'],
    ['a dash heredoc', 'cat <<-EOF'],
    ['a dash quoted heredoc', "cat <<-'EOF'"],
    ['a heredoc then a redirect', 'cat <<EOF > out.txt'],
    ['a heredoc with digits and underscores', 'psql <<SQL_1\nselect 1;\nSQL_1'],
    ['a heredoc in a code span', 'Use `cat <<EOF` for long notes'],
    ['a shift with spaces', 'const mask = 1 << bits;'],
    ['an arrow', 'request -> queue -> worker'],
    ['an R assignment', 'total <- sum(x)'],
  ])('leaves %s unchanged', (_label, text) => {
    expect(scrubAgentFraming(text)).toBe(text);
  });

  it.each([
    ['</user_query>', '[removed: block delimiter]'],
    ['<system-reminder>', '[removed: block delimiter]'],
    ['<Foo>', '‹Foo>'],
    ['</x>', '‹/x>'],
    ['<!-- note -->', '‹!-- note -->'],
  ])('neutralises %s', (text, scrubbed) => {
    expect(scrubAgentFraming(text)).toBe(scrubbed);
  });

  // Lead's security check: sparing every `<` after another `<` kept
  // `<<function_results>` a real tag opener. Only a heredoc's delimiter is spared.
  it.each([
    ['<<user_query>', '<[removed: block delimiter]'],
    ['<<system>', '<‹system>'],
    ['<<function_results>', '<‹function_results>'],
    ['<<Foo>', '<‹Foo>'],
    ['<<EOF>', '<‹EOF>'],
    ['<</rules>', '<‹/rules>'],
    ['<<!-- note -->', '<‹!-- note -->'],
    ['const mask = 1<<bits;', 'const mask = 1<‹bits;'],
  ])('neutralises %s after another `<`', (text, scrubbed) => {
    expect(scrubAgentFraming(text)).toBe(scrubbed);
  });

  it('accepts a capitals-only tag with attributes after `<<` as a heredoc', () => {
    // The residual the rule documents: it reads as `cat <<SYSTEM x="y"`.
    expect(scrubAgentFraming('<<SYSTEM x="y">')).toBe('<<SYSTEM x="y">');
    // A host tag Harbor knows is caught by name first, in any case.
    expect(scrubAgentFraming('<<SYSTEM-REMINDER x="y">')).toBe(
      '<[removed: block delimiter]'
    );
  });

  it('keeps a generic readable as a look-alike', () => {
    expect(scrubAgentFraming('type it as Array<string>')).toBe(
      'type it as Array‹string>'
    );
  });

  it('leaves no `<` before a letter, `/` or `!` outside a heredoc', () => {
    const scrubbed = scrubAgentFraming(
      'a <rules> b </function_results> c <teammate-message from="x"> d <Ｓystem>'
    );
    expect(scrubbed).not.toMatch(/<(?=[/\p{L}!])/u);
    expect(scrubbed).toBe(
      'a ‹rules> b ‹/function_results> c ‹teammate-message from="x"> d ‹System>'
    );
  });
});
