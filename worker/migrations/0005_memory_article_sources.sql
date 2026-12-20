-- Compact, verified source coordinates for each current V3 article paragraph.
ALTER TABLE memory_nodes ADD COLUMN source_links TEXT NOT NULL DEFAULT '[]';
ALTER TABLE memory_quotes ADD COLUMN author_id TEXT NOT NULL DEFAULT '';
ALTER TABLE memory_quotes ADD COLUMN channel_name TEXT NOT NULL DEFAULT '';
