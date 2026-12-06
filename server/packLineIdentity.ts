export const packSourceFingerprint =
  "md5(jsonb_build_array(i.name,i.variant,i.dosage,i.type,i.quantity,i.article_id,i.is_plug_play,i.is_nasal_diy_set,i.is_nasal_spray)::text)";
