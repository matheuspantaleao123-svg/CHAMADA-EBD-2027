const { createClient } = require('@supabase/supabase-js');

function getSupabase() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const supabase = getSupabase();
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      error: 'SUPABASE_NOT_CONFIGURED',
      message: 'Variáveis SUPABASE_URL e SUPABASE_ANON_KEY não configuradas na Vercel.'
    });
  }

  try {
    if (req.method === 'GET') {
      const [classesRes, attRes, cfgRes] = await Promise.all([
        supabase.from('ebd_classes').select('id, name, sort_order, students').order('sort_order', { ascending: true }).order('name', { ascending: true }),
        supabase.from('ebd_attendance').select('class_id, marks, part, extra'),
        supabase.from('ebd_config').select('themes, titles').eq('id', 'main').maybeSingle()
      ]);

      if (classesRes.error) throw classesRes.error;
      if (attRes.error) throw attRes.error;
      if (cfgRes.error) throw cfgRes.error;

      const classes = (classesRes.data || []).map((r) => ({
        id: r.id,
        name: r.name,
        order: Number(r.sort_order) || 0,
        students: Array.isArray(r.students) ? r.students : []
      }));

      const att = {};
      for (const r of (attRes.data || [])) {
        att[r.class_id] = {
          marks: r.marks || {},
          part: r.part || {},
          extra: r.extra || {}
        };
      }

      const cfg = cfgRes.data
        ? { themes: cfgRes.data.themes || {}, titles: cfgRes.data.titles || {} }
        : { themes: {}, titles: {} };

      return res.status(200).json({ ok: true, classes, att, cfg });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const { action } = body;

      if (action === 'saveClass') {
        const c = body.classData || {};
        if (!c.id) return res.status(400).json({ ok: false, error: 'Missing class id' });
        const { error: clsErr } = await supabase.from('ebd_classes').upsert({
          id: c.id,
          name: c.name || 'Turma',
          sort_order: Number(c.order) || 0,
          students: c.students || [],
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });
        if (clsErr) throw clsErr;

        const { error: attErr } = await supabase.from('ebd_attendance').upsert({
          class_id: c.id
        }, { onConflict: 'class_id', ignoreDuplicates: true });
        if (attErr) throw attErr;

        return res.status(200).json({ ok: true });
      }

      if (action === 'deleteClass') {
        const { classId } = body;
        if (!classId) return res.status(400).json({ ok: false, error: 'Missing classId' });
        const { error: clsErr } = await supabase.from('ebd_classes').delete().eq('id', classId);
        if (clsErr) throw clsErr;
        const { error: attErr } = await supabase.from('ebd_attendance').delete().eq('class_id', classId);
        if (attErr) throw attErr;
        return res.status(200).json({ ok: true });
      }

      if (action === 'patchAtt') {
        const { classId, section, date, data } = body;
        if (!classId || !date || !data || !['marks', 'part', 'extra'].includes(section)) {
          return res.status(400).json({ ok: false, error: 'Invalid patchAtt payload' });
        }
        const { error } = await supabase.rpc('ebd_patch_att', {
          p_class_id: classId,
          p_section: section,
          p_date: date,
          p_data: data
        });
        if (error) throw error;
        return res.status(200).json({ ok: true });
      }

      if (action === 'saveCfg') {
        const { error } = await supabase.rpc('ebd_save_cfg', {
          p_themes: body.themes || {},
          p_titles: body.titles || {}
        });
        if (error) throw error;
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ ok: false, error: 'Unknown action' });
    }

    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('Supabase API error:', err);
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR', message: err.message });
  }
};
