const fs = require('fs');
const path = require('path');
const { neon } = require('@neondatabase/serverless');

function getSql() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) return null;
  return neon(url);
}

async function ensureSchema(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS ebd_classes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_order BIGINT NOT NULL DEFAULT 0,
      students JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ebd_attendance (
      class_id TEXT PRIMARY KEY,
      marks JSONB NOT NULL DEFAULT '{}'::jsonb,
      part JSONB NOT NULL DEFAULT '{}'::jsonb,
      extra JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ebd_config (
      id TEXT PRIMARY KEY,
      themes JSONB NOT NULL DEFAULT '{}'::jsonb,
      titles JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function seedIfEmpty(sql) {
  const existing = await sql`SELECT COUNT(*)::int AS cnt FROM ebd_classes`;
  const existingCfg = await sql`SELECT COUNT(*)::int AS cnt FROM ebd_config`;
  if ((existing[0]?.cnt || 0) > 0 || (existingCfg[0]?.cnt || 0) > 0) return;

  const seedPath = path.join(process.cwd(), 'dados.json');
  if (!fs.existsSync(seedPath)) return;

  const raw = fs.readFileSync(seedPath, 'utf8');
  const seed = JSON.parse(raw);

  const classes = seed.classes || {};
  for (const [id, c] of Object.entries(classes)) {
    await sql`
      INSERT INTO ebd_classes (id, name, sort_order, students)
      VALUES (${id}, ${c.name || 'Turma'}, ${Number(c.order) || 0}, ${JSON.stringify(c.students || [])}::jsonb)
      ON CONFLICT (id) DO NOTHING
    `;
  }

  const att = seed.att || {};
  for (const [classId, a] of Object.entries(att)) {
    await sql`
      INSERT INTO ebd_attendance (class_id, marks, part, extra)
      VALUES (
        ${classId},
        ${JSON.stringify(a.marks || {})}::jsonb,
        ${JSON.stringify(a.part || {})}::jsonb,
        ${JSON.stringify(a.extra || {})}::jsonb
      )
      ON CONFLICT (class_id) DO NOTHING
    `;
  }

  const cfg = (seed.config && seed.config.main) || {};
  await sql`
    INSERT INTO ebd_config (id, themes, titles)
    VALUES ('main', ${JSON.stringify(cfg.themes || {})}::jsonb, ${JSON.stringify(cfg.titles || {})}::jsonb)
    ON CONFLICT (id) DO NOTHING
  `;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const sql = getSql();
  if (!sql) {
    return res.status(503).json({
      ok: false,
      error: 'DATABASE_URL_NOT_SET',
      message: 'Variável DATABASE_URL do Neon não configurada na Vercel.'
    });
  }

  try {
    await ensureSchema(sql);

    if (req.method === 'GET') {
      await seedIfEmpty(sql);
      const classRows = await sql`SELECT id, name, sort_order, students FROM ebd_classes ORDER BY sort_order ASC, name ASC`;
      const attRows = await sql`SELECT class_id, marks, part, extra FROM ebd_attendance`;
      const cfgRows = await sql`SELECT themes, titles FROM ebd_config WHERE id = 'main' LIMIT 1`;

      const classes = classRows.map((r) => ({
        id: r.id,
        name: r.name,
        order: Number(r.sort_order) || 0,
        students: Array.isArray(r.students) ? r.students : []
      }));

      const att = {};
      for (const r of attRows) {
        att[r.class_id] = {
          marks: r.marks || {},
          part: r.part || {},
          extra: r.extra || {}
        };
      }

      const cfg = cfgRows[0]
        ? { themes: cfgRows[0].themes || {}, titles: cfgRows[0].titles || {} }
        : { themes: {}, titles: {} };

      return res.status(200).json({ ok: true, classes, att, cfg });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const { action } = body;

      if (action === 'saveClass') {
        const c = body.classData || {};
        if (!c.id) return res.status(400).json({ ok: false, error: 'Missing class id' });
        await sql`
          INSERT INTO ebd_classes (id, name, sort_order, students, updated_at)
          VALUES (${c.id}, ${c.name || 'Turma'}, ${Number(c.order) || 0}, ${JSON.stringify(c.students || [])}::jsonb, NOW())
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            sort_order = EXCLUDED.sort_order,
            students = EXCLUDED.students,
            updated_at = NOW()
        `;
        await sql`INSERT INTO ebd_attendance (class_id) VALUES (${c.id}) ON CONFLICT (class_id) DO NOTHING`;
        return res.status(200).json({ ok: true });
      }

      if (action === 'deleteClass') {
        const { classId } = body;
        if (!classId) return res.status(400).json({ ok: false, error: 'Missing classId' });
        await sql`DELETE FROM ebd_classes WHERE id = ${classId}`;
        await sql`DELETE FROM ebd_attendance WHERE class_id = ${classId}`;
        return res.status(200).json({ ok: true });
      }

      if (action === 'patchAtt') {
        const { classId, section, date, data } = body;
        if (!classId || !date || !data || !['marks', 'part', 'extra'].includes(section)) {
          return res.status(400).json({ ok: false, error: 'Invalid patchAtt payload' });
        }
        await sql`INSERT INTO ebd_attendance (class_id) VALUES (${classId}) ON CONFLICT (class_id) DO NOTHING`;
        const patchJson = JSON.stringify(data);
        if (section === 'marks') {
          await sql`
            UPDATE ebd_attendance
            SET marks = jsonb_set(COALESCE(marks, '{}'::jsonb), ARRAY[${date}], COALESCE(marks->${date}, '{}'::jsonb) || ${patchJson}::jsonb, true),
                updated_at = NOW()
            WHERE class_id = ${classId}
          `;
        } else if (section === 'part') {
          await sql`
            UPDATE ebd_attendance
            SET part = jsonb_set(COALESCE(part, '{}'::jsonb), ARRAY[${date}], COALESCE(part->${date}, '{}'::jsonb) || ${patchJson}::jsonb, true),
                updated_at = NOW()
            WHERE class_id = ${classId}
          `;
        } else {
          await sql`
            UPDATE ebd_attendance
            SET extra = jsonb_set(COALESCE(extra, '{}'::jsonb), ARRAY[${date}], COALESCE(extra->${date}, '{}'::jsonb) || ${patchJson}::jsonb, true),
                updated_at = NOW()
            WHERE class_id = ${classId}
          `;
        }
        return res.status(200).json({ ok: true });
      }

      if (action === 'saveCfg') {
        const themesJson = JSON.stringify(body.themes || {});
        const titlesJson = JSON.stringify(body.titles || {});
        await sql`
          INSERT INTO ebd_config (id, themes, titles, updated_at)
          VALUES ('main', ${themesJson}::jsonb, ${titlesJson}::jsonb, NOW())
          ON CONFLICT (id) DO UPDATE SET
            themes = COALESCE(ebd_config.themes, '{}'::jsonb) || ${themesJson}::jsonb,
            titles = COALESCE(ebd_config.titles, '{}'::jsonb) || ${titlesJson}::jsonb,
            updated_at = NOW()
        `;
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ ok: false, error: 'Unknown action' });
    }

    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('Neon API error:', err);
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR', message: err.message });
  }
};
