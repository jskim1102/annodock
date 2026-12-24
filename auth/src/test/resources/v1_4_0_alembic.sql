-- v1.4.0의 'alembic upgrade head --sql' 출력. 직접 수정하지 않음
BEGIN;

CREATE TABLE alembic_version (
    version_num VARCHAR(32) NOT NULL,
    CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num)
);

-- Running upgrade  -> 45f972df44e3

CREATE TABLE users (
    id SERIAL NOT NULL,
    email VARCHAR NOT NULL,
    username VARCHAR,
    password_hash VARCHAR,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (email),
    UNIQUE (username)
);

CREATE TABLE auth_identities (
    id SERIAL NOT NULL,
    user_id INTEGER NOT NULL,
    provider VARCHAR NOT NULL,
    provider_uid VARCHAR NOT NULL,
    email VARCHAR,
    PRIMARY KEY (id),
    FOREIGN KEY(user_id) REFERENCES users (id),
    CONSTRAINT uq_provider_uid UNIQUE (provider, provider_uid)
);

CREATE TABLE password_resets (
    id SERIAL NOT NULL,
    token_hash VARCHAR NOT NULL,
    user_id INTEGER NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used BOOLEAN NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY(user_id) REFERENCES users (id),
    UNIQUE (token_hash)
);

CREATE TABLE refresh_tokens (
    id SERIAL NOT NULL,
    token_hash VARCHAR NOT NULL,
    user_id INTEGER NOT NULL,
    chain_id UUID NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked BOOLEAN NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY(user_id) REFERENCES users (id),
    UNIQUE (token_hash)
);

CREATE INDEX ix_refresh_tokens_chain_id ON refresh_tokens (chain_id);

INSERT INTO alembic_version (version_num) VALUES ('45f972df44e3') RETURNING alembic_version.version_num;

-- Running upgrade 45f972df44e3 -> 1abef9c07705

CREATE TABLE oauth_states (
    id SERIAL NOT NULL,
    state_hash VARCHAR NOT NULL,
    code_verifier VARCHAR NOT NULL,
    provider VARCHAR NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used BOOLEAN NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (state_hash)
);

CREATE TABLE oauth_codes (
    id SERIAL NOT NULL,
    code_hash VARCHAR NOT NULL,
    user_id INTEGER NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used BOOLEAN NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY(user_id) REFERENCES users (id),
    UNIQUE (code_hash)
);

UPDATE alembic_version SET version_num='1abef9c07705' WHERE alembic_version.version_num = '45f972df44e3';

-- Running upgrade 1abef9c07705 -> b23f467001cb

ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

UPDATE alembic_version SET version_num='b23f467001cb' WHERE alembic_version.version_num = '1abef9c07705';

-- Running upgrade b23f467001cb -> aa038b574ef1

ALTER TABLE users ADD COLUMN email_verified_at TIMESTAMP WITH TIME ZONE;

CREATE TABLE email_verifications (
    id SERIAL NOT NULL,
    token_hash VARCHAR NOT NULL,
    user_id INTEGER NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used BOOLEAN DEFAULT false NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (token_hash),
    FOREIGN KEY(user_id) REFERENCES users (id)
);

UPDATE alembic_version SET version_num='aa038b574ef1' WHERE alembic_version.version_num = 'b23f467001cb';

-- Running upgrade aa038b574ef1 -> 56cb8b7f20a4

UPDATE users SET email_verified_at = now()
        WHERE email IS NOT NULL AND email_verified_at IS NULL
          AND EXISTS (
              SELECT 1 FROM auth_identities
              WHERE user_id = users.id AND provider IN ('google', 'kakao')
          );

UPDATE alembic_version SET version_num='56cb8b7f20a4' WHERE alembic_version.version_num = 'aa038b574ef1';

-- Running upgrade 56cb8b7f20a4 -> a7bd24c390e1

ALTER TABLE oauth_states ADD COLUMN browser_hash VARCHAR;

UPDATE alembic_version SET version_num='a7bd24c390e1' WHERE alembic_version.version_num = '56cb8b7f20a4';

-- Running upgrade a7bd24c390e1 -> f36c8d250b17

UPDATE users SET email = NULL
        WHERE email IS NOT NULL AND password_hash IS NULL AND email_verified_at IS NULL
          AND EXISTS (
              SELECT 1 FROM auth_identities WHERE user_id = users.id AND provider = 'naver'
          )
          AND NOT EXISTS (
              SELECT 1 FROM auth_identities WHERE user_id = users.id AND provider <> 'naver'
          );

UPDATE alembic_version SET version_num='f36c8d250b17' WHERE alembic_version.version_num = 'a7bd24c390e1';

-- Running upgrade f36c8d250b17 -> c41d7e0a9b52

CREATE INDEX ix_refresh_tokens_expires_at ON refresh_tokens (expires_at);

CREATE INDEX ix_refresh_tokens_user_id ON refresh_tokens (user_id);

CREATE INDEX ix_password_resets_expires_at ON password_resets (expires_at);

CREATE INDEX ix_email_verifications_expires_at ON email_verifications (expires_at);

CREATE INDEX ix_oauth_states_expires_at ON oauth_states (expires_at);

CREATE INDEX ix_oauth_codes_expires_at ON oauth_codes (expires_at);

UPDATE alembic_version SET version_num='c41d7e0a9b52' WHERE alembic_version.version_num = 'f36c8d250b17';

-- Running upgrade c41d7e0a9b52 -> d5a83f6c17e4

ALTER TABLE users ADD COLUMN email_verification_required BOOLEAN DEFAULT false NOT NULL;

UPDATE alembic_version SET version_num='d5a83f6c17e4' WHERE alembic_version.version_num = 'c41d7e0a9b52';

COMMIT;

