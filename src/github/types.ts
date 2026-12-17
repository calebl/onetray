/** The parts of GitHub's REST JSON that onetray reads. Everything else is ignored. */

export interface GhUser {
  id: number;
  login: string;
  name?: string | null;
}

/** One entry of GET /user/emails (needs the `user:email` scope). */
export interface GhEmail {
  email: string;
  verified: boolean;
  primary?: boolean;
}

/** One thread of GET /notifications. */
export interface GhThread {
  id: string;
  unread?: boolean;
  reason: string;
  updated_at: string;
  last_read_at?: string | null;
  subject: {
    title: string;
    type: string;
    url: string | null;
    latest_comment_url?: string | null;
  };
  repository: {
    full_name: string;
    html_url?: string;
  };
}

/** GitHub's OAuth token answer; a refused exchange answers 200 with `error`. */
export interface GhToken {
  access_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}
