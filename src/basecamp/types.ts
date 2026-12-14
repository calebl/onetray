/** The parts of Basecamp 5's JSON that onetray reads. Everything else is ignored. */

export interface BcPerson {
  id: number;
  name?: string;
  email_address?: string;
  attachable_sgid?: string;
  client?: boolean;
  time_zone?: string;
}

export interface BcAccount {
  product: string;
  id: number;
  name: string;
  href: string;
  app_href: string;
}

export interface BcAuthorization {
  expires_at?: string;
  identity: { id: number; first_name?: string; last_name?: string; email_address?: string };
  accounts: BcAccount[];
}

/** One item of /my/readings.json. */
export interface BcReading {
  id: number;
  created_at?: string;
  updated_at?: string;
  section?: string; // inbox | chats | pings | bubbles | mentions
  unread_count?: number | null;
  unread_at?: string | null;
  read_at?: string | null;
  readable_identifier?: string;
  title?: string;
  type?: string;
  bucket_name?: string;
  creator?: BcPerson;
  content_excerpt?: string;
  app_url?: string;
  subscription_url?: string;
  participants?: BcPerson[];
}

export interface BcReadings {
  unreads?: BcReading[];
  reads?: BcReading[];
}

export interface BcComment {
  id: number;
  created_at: string;
  content?: string;
  app_url?: string;
  creator?: BcPerson;
  parent?: { id: number; title?: string; type?: string; app_url?: string };
  bucket?: { id: number; name?: string };
}

export type BcLine = BcComment;

export interface BcProject {
  id: number;
  name: string;
  status?: string;
}

export interface BcWebhook {
  id: number;
  payload_url: string;
  active?: boolean;
}

export interface BcToken {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}
