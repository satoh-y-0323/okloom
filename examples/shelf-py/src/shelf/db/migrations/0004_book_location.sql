-- 本の置き場所（棚の名前）。前からある本は空にする
ALTER TABLE books ADD COLUMN location TEXT NOT NULL DEFAULT '';
