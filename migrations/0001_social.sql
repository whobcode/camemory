-- The public Videos side (ported from mevid). Accounts and media stay in the Library
-- Durable Object; posts copy the author's id and name so nothing here joins across stores.

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  is_adult INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE posts (
  -- Media posts use the Library item's id (so /v/<id> and the item line up); link posts get
  -- a new id in the same time-sortable format.
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,          -- account id, or 'owner'
  author_name TEXT NOT NULL,
  author_key TEXT NOT NULL,         -- lowercased name, for /u/<name>
  kind TEXT NOT NULL,               -- 'media' | 'link'
  media_id TEXT,                    -- kind = 'media': the Library item
  media_kind TEXT,                  -- 'photo' | 'video'
  has_thumb INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  source_url TEXT,                  -- kind = 'link': the page it came from
  embed_url TEXT,                   -- kind = 'link': the player (an allowed host)
  provider TEXT,
  thumb_url TEXT,                   -- kind = 'link': the provider's thumbnail
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  is_adult INTEGER NOT NULL DEFAULT 0, -- copied from the category, for cheap filtering
  visibility TEXT NOT NULL DEFAULT 'public', -- 'public' | 'unlisted'
  view_count INTEGER NOT NULL DEFAULT 0,
  like_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_posts_media ON posts(media_id) WHERE media_id IS NOT NULL;
CREATE INDEX idx_posts_feed ON posts(visibility, is_adult, id DESC);
CREATE INDEX idx_posts_category ON posts(category_id, id DESC);
CREATE INDEX idx_posts_author ON posts(author_key, id DESC);

CREATE TABLE post_tags (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (post_id, tag)
);
CREATE INDEX idx_post_tags_tag ON post_tags(tag);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_comments_post ON comments(post_id, created_at);

CREATE TABLE likes (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);

INSERT INTO categories (name, slug, description, is_adult) VALUES
  ('Gaming', 'gaming', 'Gaming videos, walkthroughs, and esports', 0),
  ('Music', 'music', 'Music videos, covers, and performances', 0),
  ('Education', 'education', 'Tutorials, lectures, and how-to guides', 0),
  ('Entertainment', 'entertainment', 'Comedy, vlogs, and general entertainment', 0),
  ('Technology', 'technology', 'Tech reviews, programming, and science', 0),
  ('Sports', 'sports', 'Sports highlights, training, and fitness', 0),
  ('News', 'news', 'News coverage and current events', 0),
  ('Art & Design', 'art-design', 'Creative arts, design, and animation', 0),
  ('Legal+', 'legal-plus', 'Adult content for viewers 18 and above', 1);
