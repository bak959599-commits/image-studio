-- 画布保存加入版本核对的版本建出来的全部表、索引和触发器，由那个版本的 getDb() 生成，供 schema-upgrade.node.ts 使用。
-- 代表真实存在的旧数据库：以后修改表结构时不要跟着改这个文件。
CREATE TABLE generation_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      conversation_id TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('text_to_image', 'image_to_image', 'edit_image')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
      progress_stage TEXT NOT NULL DEFAULT 'queued',
      prompt TEXT NOT NULL,
      fixed_prompt TEXT,
      prompt_suffix TEXT,
      negative_prompt TEXT,
      size TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity IN (1, 2, 4)),
      requested_concurrency INTEGER,
      template_id TEXT,
      source_image_id TEXT,
      reference_image_id TEXT,
      reference_strength REAL NOT NULL DEFAULT 0.6,
      style_strength REAL NOT NULL DEFAULT 0.7,
      cost_estimate REAL NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    , reference_image_ids TEXT, model_id TEXT, model_name TEXT, quality TEXT, heartbeat_at TEXT, image_count INTEGER, resolution TEXT, requested_size TEXT, reference_count INTEGER, credits_per_image INTEGER, credits_surcharge INTEGER, credits_charged INTEGER, credits_per_usd REAL, credits_quoted INTEGER, upstream_cost_usd REAL, upstream_text_tokens_in INTEGER, upstream_image_tokens_in INTEGER, upstream_image_tokens_out INTEGER);
CREATE TABLE generated_images (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('text_to_image', 'image_to_image', 'edit_image')),
      template_id TEXT,
      created_at TEXT NOT NULL, pixel_width INTEGER, pixel_height INTEGER,
      FOREIGN KEY (task_id) REFERENCES generation_tasks(id) ON DELETE CASCADE
    );
CREATE TABLE source_images (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      original_name TEXT,
      mime_type TEXT,
      created_at TEXT NOT NULL
    );
CREATE TABLE canvas_projects (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE,
      name TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , version TEXT, snapshot_format INTEGER);
CREATE TABLE templates (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('use_case', 'platform', 'company')),
      description TEXT,
      default_prompt TEXT NOT NULL,
      default_negative_prompt TEXT,
      default_size TEXT NOT NULL,
      default_reference_strength REAL NOT NULL DEFAULT 0.6,
      default_style_strength REAL NOT NULL DEFAULT 0.7,
      source_image_id TEXT,
      template_variables TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE usage_daily (
      date TEXT PRIMARY KEY,
      total_tasks INTEGER NOT NULL DEFAULT 0,
      succeeded_tasks INTEGER NOT NULL DEFAULT 0,
      failed_tasks INTEGER NOT NULL DEFAULT 0,
      total_images INTEGER NOT NULL DEFAULT 0,
      estimated_cost REAL NOT NULL DEFAULT 0
    );
CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL,
      fixed_prompt_enabled INTEGER NOT NULL DEFAULT 0,
      fixed_prompt TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      task_id TEXT,
      image_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
CREATE TABLE user_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      monthly_quota INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      group_id TEXT,
      monthly_quota INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, credit_balance INTEGER NOT NULL DEFAULT 0, admin_since TEXT,
      FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE SET NULL
    );
CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, confirm_failures INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
CREATE TABLE openai_oauth_accounts (
      id TEXT PRIMARY KEY,
      email TEXT,
      account_id TEXT,
      user_id TEXT,
      organization_id TEXT,
      plan_type TEXT,
      client_id TEXT NOT NULL,
      access_token_ciphertext TEXT NOT NULL,
      refresh_token_ciphertext TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'error', 'disabled')),
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE openai_oauth_sessions (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE image_models (
      id TEXT PRIMARY KEY,
      api_model TEXT NOT NULL,
      display_name TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      cost_per_image REAL NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL,
      channels_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , price_json TEXT, gateway_json TEXT, gateway_channel_id TEXT, source_label TEXT);
CREATE TABLE credit_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      task_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('consume', 'refund', 'topup', 'adjustment', 'monthly_reset')),
      allowance_delta INTEGER NOT NULL DEFAULT 0,
      balance_delta INTEGER NOT NULL DEFAULT 0,
      balance_after INTEGER NOT NULL DEFAULT 0,
      allowance_month TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      actor_user_id TEXT,
      created_at TEXT NOT NULL
    , recharge_order_no TEXT, redeem_code_id TEXT);
CREATE TABLE recharge_orders (
      order_no TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
      credits INTEGER NOT NULL CHECK (credits > 0),
      credits_per_yuan INTEGER NOT NULL,
      pay_type TEXT NOT NULL,
      pay_type_label TEXT NOT NULL,
      title TEXT NOT NULL,
      merchant_id TEXT NOT NULL,
      gateway_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
      trade_no TEXT,
      manual_trade_no TEXT,
      manual_note TEXT,
      manual_reason TEXT,
      manual_platform_reply TEXT,
      manual_actor_id TEXT,
      manual_actor_name TEXT,
      manual_actor_email TEXT,
      paid_via TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      paid_at TEXT,
      confirmed_at TEXT,
      unconfirmed_reason TEXT,
      voided_at TEXT,
      void_reason TEXT,
      void_actor_id TEXT,
      void_actor_name TEXT,
      void_actor_email TEXT,
      review_result TEXT CHECK (review_result IN ('received', 'reclaimed')),
      review_note TEXT,
      reviewed_at TEXT,
      reviewer_id TEXT,
      reviewer_name TEXT,
      reviewer_email TEXT,
      CHECK (voided_at IS NULL OR status = 'pending')
    );
CREATE TABLE recharge_events (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK (category IN ('action', 'info')),
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      verified INTEGER NOT NULL,
      user_id TEXT,
      order_no TEXT NOT NULL,
      trade_no TEXT NOT NULL,
      amount TEXT NOT NULL,
      merchant_id TEXT NOT NULL,
      trade_status TEXT NOT NULL,
      related_order_no TEXT,
      other_trade_no TEXT,
      detail TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resolved_at TEXT,
      resolve_note TEXT,
      resolver_id TEXT,
      resolver_name TEXT,
      resolver_email TEXT
    );
CREATE TABLE recharge_queries (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      order_no TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
CREATE TABLE recharge_setting_changes (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT NOT NULL,
      account_changed INTEGER NOT NULL,
      sensitive INTEGER NOT NULL,
      changes_json TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
CREATE TABLE redeem_batches (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('generated', 'manual', 'api')),
      note TEXT NOT NULL,
      credits INTEGER,
      max_uses INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      total_credits INTEGER NOT NULL,
      expires_at TEXT,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT,
      api_key_id TEXT,
      request_id TEXT,
      request_json TEXT,
      -- 第一次用去重标识重取的时间，用来限制一个密钥能重取多少批
      replayed_at TEXT,
      created_at TEXT NOT NULL
    );
CREATE TABLE redeem_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      display TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      source TEXT NOT NULL,
      key_id TEXT,
      credits INTEGER NOT NULL CHECK (credits > 0),
      max_uses INTEGER NOT NULL CHECK (max_uses > 0),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
      expires_at TEXT,
      disabled_at TEXT,
      -- 单独停用、随整个批次、随整个密钥。范围越小越具体，整个密钥启用时不能把单独停用的批次也恢复
      disabled_scope TEXT CHECK (disabled_scope IN ('single', 'batch', 'key')),
      -- 作废：多半已经给买家退了款，写上之后任何操作都不能清除
      voided_at TEXT,
      disable_reason TEXT,
      -- 最近一次把完整的卡密交出去的时间：导出、接口返回给发卡平台、手动添加（原文本来就在外面）
      exported_at TEXT,
      created_at TEXT NOT NULL,
      state TEXT GENERATED ALWAYS AS (
        CASE WHEN used_count >= max_uses THEN 'used' WHEN voided_at IS NOT NULL THEN 'voided' WHEN disabled_at IS NOT NULL THEN 'disabled' ELSE 'active' END
      ) VIRTUAL
    );
CREATE TABLE redeem_redemptions (
      id TEXT PRIMARY KEY,
      code_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (code_id, user_id)
    );
CREATE TABLE redeem_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      allowed_ips TEXT NOT NULL,
      daily_credits INTEGER NOT NULL,
      max_credits_per_call INTEGER NOT NULL,
      creator_id TEXT NOT NULL,
      creator_name TEXT NOT NULL,
      creator_email TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      last_used_ip TEXT,
      -- 去重标识对不上的次数，从 conflicts_since 起算 24 小时。不从调用记录里数：那些记录会清理，也有条数上限
      conflicts INTEGER NOT NULL DEFAULT 0,
      conflicts_since TEXT,
      deleted_at TEXT
    );
CREATE TABLE redeem_logs (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT,
      batch_id TEXT,
      key_id TEXT,
      -- 重新下载时，是哪一次导出
      export_id TEXT,
      quantity INTEGER,
      credits INTEGER,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE redeem_log_codes (
      log_id TEXT NOT NULL,
      code TEXT NOT NULL,
      display TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      credits INTEGER NOT NULL,
      previous_state TEXT NOT NULL,
      previous_scope TEXT,
      previous_reason TEXT
    );
CREATE TABLE redeem_export_codes (
      export_id TEXT NOT NULL,
      code_id TEXT NOT NULL,
      PRIMARY KEY (export_id, code_id)
    ) WITHOUT ROWID;
CREATE TABLE redeem_calls (
      id TEXT PRIMARY KEY,
      key_id TEXT,
      batch_id TEXT,
      action TEXT NOT NULL,
      status INTEGER NOT NULL,
      error TEXT,
      quantity INTEGER,
      credits INTEGER,
      ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE admin_changes (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      user_email TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
CREATE TABLE task_finance (
      task_id TEXT PRIMARY KEY,
      user_id TEXT,
      model_id TEXT,
      model_name TEXT,
      channel_id TEXT,
      channel_name TEXT,
      status TEXT NOT NULL,
      images INTEGER NOT NULL DEFAULT 0,
      credits_charged INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      upstream_cost_usd REAL,
      reference_count INTEGER NOT NULL DEFAULT 0,
      text_tokens_in INTEGER,
      image_tokens_in INTEGER,
      image_tokens_out INTEGER,
      created_at TEXT NOT NULL
    , credits_per_usd REAL, credits_quoted INTEGER);
CREATE INDEX idx_generation_tasks_status_created
      ON generation_tasks (status, created_at);
CREATE INDEX idx_generation_tasks_created
      ON generation_tasks (created_at);
CREATE INDEX idx_generated_images_created
      ON generated_images (created_at);
CREATE INDEX idx_generated_images_mode
      ON generated_images (mode);
CREATE INDEX idx_generated_images_task
      ON generated_images (task_id, created_at);
CREATE INDEX idx_generated_images_template
      ON generated_images (template_id);
CREATE INDEX idx_templates_category
      ON templates (category);
CREATE INDEX idx_conversations_updated
      ON conversations (updated_at);
CREATE INDEX idx_conversation_messages_conversation
      ON conversation_messages (conversation_id, created_at);
CREATE INDEX idx_users_group
      ON users (group_id);
CREATE INDEX idx_sessions_token
      ON sessions (token_hash);
CREATE INDEX idx_openai_oauth_accounts_status
      ON openai_oauth_accounts (status, expires_at);
CREATE INDEX idx_openai_oauth_accounts_account
      ON openai_oauth_accounts (account_id);
CREATE INDEX idx_openai_oauth_sessions_expires
      ON openai_oauth_sessions (expires_at);
CREATE INDEX idx_generation_tasks_user
      ON generation_tasks (user_id, created_at);
CREATE INDEX idx_generation_tasks_conversation
      ON generation_tasks (conversation_id, created_at);
CREATE INDEX idx_templates_owner
      ON templates (owner_user_id, created_at);
CREATE INDEX idx_users_status
      ON users (status, created_at);
CREATE INDEX idx_canvas_projects_user
      ON canvas_projects (user_id);
CREATE INDEX idx_credit_ledger_user ON credit_ledger (user_id, created_at);
CREATE INDEX idx_credit_ledger_month ON credit_ledger (user_id, allowance_month);
CREATE INDEX idx_credit_ledger_task ON credit_ledger (task_id);
CREATE INDEX idx_credit_ledger_created ON credit_ledger (created_at);
CREATE UNIQUE INDEX idx_credit_ledger_reset
      ON credit_ledger (user_id, allowance_month) WHERE type = 'monthly_reset';
CREATE INDEX idx_recharge_orders_user ON recharge_orders (user_id, created_at);
CREATE INDEX idx_recharge_orders_created ON recharge_orders (created_at);
CREATE INDEX idx_recharge_orders_trade ON recharge_orders (trade_no COLLATE NOCASE) WHERE trade_no IS NOT NULL;
CREATE INDEX idx_recharge_orders_manual ON recharge_orders (manual_trade_no COLLATE NOCASE) WHERE manual_trade_no IS NOT NULL;
CREATE TRIGGER trg_recharge_manual_trade_no
    BEFORE UPDATE OF manual_trade_no ON recharge_orders
    WHEN NEW.manual_trade_no IS NOT NULL AND EXISTS (
      SELECT 1 FROM recharge_orders o
      WHERE o.order_no <> NEW.order_no AND (o.merchant_id = NEW.merchant_id OR o.gateway_url = NEW.gateway_url)
        AND (o.trade_no = NEW.manual_trade_no COLLATE NOCASE OR o.manual_trade_no = NEW.manual_trade_no COLLATE NOCASE)
    )
    BEGIN
      SELECT RAISE(ABORT, 'trade number already used by another order');
    END;
CREATE INDEX idx_recharge_events_seen ON recharge_events (category, verified, last_seen_at);
CREATE INDEX idx_recharge_events_order ON recharge_events (order_no);
CREATE INDEX idx_recharge_queries_started ON recharge_queries (started_at);
CREATE INDEX idx_recharge_setting_changes ON recharge_setting_changes (changed_at);
CREATE UNIQUE INDEX idx_credit_ledger_recharge
      ON credit_ledger (recharge_order_no) WHERE recharge_order_no IS NOT NULL;
CREATE INDEX idx_redeem_batches_created ON redeem_batches (created_at);
CREATE INDEX idx_redeem_batches_key ON redeem_batches (api_key_id, created_at) WHERE api_key_id IS NOT NULL;
CREATE UNIQUE INDEX idx_redeem_batches_request ON redeem_batches (request_id, api_key_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_redeem_codes_created ON redeem_codes (created_at);
CREATE INDEX idx_redeem_codes_state ON redeem_codes (state, created_at);
CREATE INDEX idx_redeem_codes_batch ON redeem_codes (batch_id, created_at, credits, max_uses, used_count);
CREATE INDEX idx_redeem_codes_source ON redeem_codes (source, created_at);
CREATE INDEX idx_redeem_codes_key ON redeem_codes (key_id, created_at) WHERE key_id IS NOT NULL;
CREATE INDEX idx_redeem_redemptions_user ON redeem_redemptions (user_id, created_at);
CREATE INDEX idx_redeem_logs_created ON redeem_logs (created_at);
CREATE INDEX idx_redeem_logs_action ON redeem_logs (action, created_at);
CREATE INDEX idx_redeem_log_codes_log ON redeem_log_codes (log_id);
CREATE INDEX idx_redeem_log_codes_code ON redeem_log_codes (code);
CREATE INDEX idx_redeem_calls_created ON redeem_calls (created_at);
CREATE INDEX idx_redeem_calls_key ON redeem_calls (key_id, created_at);
CREATE INDEX idx_redeem_calls_refused ON redeem_calls (created_at) WHERE error IS NOT NULL;
CREATE UNIQUE INDEX idx_credit_ledger_redeem
      ON credit_ledger (redeem_code_id, user_id) WHERE redeem_code_id IS NOT NULL;
CREATE INDEX idx_admin_changes_at ON admin_changes (changed_at);
CREATE INDEX idx_task_finance_created ON task_finance (created_at);
