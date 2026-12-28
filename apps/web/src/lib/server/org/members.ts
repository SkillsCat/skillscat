// Roster queries alias the account as u. An account may own multiple public
// author profiles. Use the indexed user_id lookup once per seat and only
// link to a profile when that association is unambiguous.
export const MEMBER_AUTHOR_USERNAME_SQL = `(
  SELECT CASE WHEN count(*) = 1 THEN min(a.username) END
  FROM authors a WHERE a.user_id = u.id
)`;
