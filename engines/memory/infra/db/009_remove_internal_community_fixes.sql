-- Two fixes from Catizen's own development (test fixtures synced from a Personal workspace) were auto-published
-- to the public community library. They are not real community fixes; remove them.
DELETE FROM catizen.community_fixes
WHERE id IN (
  'sha256:cd044c3ac2acbef54312ab391c7c95e2d51ac768edeea25c8f8c306f2407c527',
  'sha256:89eaafe2db377f562a78ffefcfb809cbbe4d0916f08a61eac841ac9ba453c16a'
);
