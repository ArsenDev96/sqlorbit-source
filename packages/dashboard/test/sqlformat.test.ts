import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatSql } from '../src/sqlformat';

const squash = (s: string) => s.replace(/\s+/g, '');

describe('formatSql (display only)', () => {
  it('puts major clauses and SELECT columns on their own lines', () => {
    const sql = 'SELECT `Post`.`id` AS `Post_id`, `Post`.`title` AS `Post_title` FROM `post` `Post` INNER JOIN `user` `u` ON `u`.`id` = `Post`.`authorId` WHERE ((`u`.`id` = ?)) ORDER BY `Post`.`id` ASC LIMIT ?';
    assert.equal(
      formatSql(sql),
      [
        'SELECT',
        '  `Post`.`id` AS `Post_id`,',
        '  `Post`.`title` AS `Post_title`',
        'FROM `post` `Post`',
        'INNER JOIN `user` `u` ON `u`.`id` = `Post`.`authorId`',
        'WHERE ((`u`.`id` = ?))',
        'ORDER BY `Post`.`id` ASC',
        'LIMIT ?',
      ].join('\n'),
    );
  });

  it('only changes whitespace', () => {
    const inputs = [
      'SELECT DISTINCT a, b FROM t WHERE x IN (SELECT y FROM u WHERE z = ?) GROUP BY a HAVING COUNT(*) > ?',
      'INSERT INTO `user`(`id`, `email`) VALUES (DEFAULT, ?), ...',
      'UPDATE t SET a = ?, b = ? WHERE id = ?',
      'SELECT `from`, `where` FROM `select` WHERE "order by" = ?',
    ];
    for (const s of inputs) assert.equal(squash(formatSql(s)), squash(s), s);
  });

  it('does not break inside subqueries or quoted identifiers', () => {
    assert.equal(formatSql('SELECT `from x` FROM t WHERE id IN (SELECT id FROM u)'), 'SELECT\n  `from x`\nFROM t\nWHERE id IN (SELECT id FROM u)');
  });

  it('keeps SELECT modifiers on the SELECT line', () => {
    assert.equal(formatSql('SELECT DISTINCT a, b FROM t'), 'SELECT DISTINCT\n  a,\n  b\nFROM t');
  });
});
