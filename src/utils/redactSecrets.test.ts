import { SECRET_KEY_NAME, redactSecrets } from './redactSecrets'

describe('SECRET_KEY_NAME', () => {
  it.each([
    'clientSecret',
    'webhookSecret',
    'alchemyApiKey',
    'accessToken',
    'client_secret',
    'x-api-key',
    'Authorization',
  ])('should match %s', (name) => {
    expect(SECRET_KEY_NAME.test(name)).toBe(true)
  })

  it.each(['token', 'tokenSymbol', 'monkey', 'secretary', 'address'])('should not match %s', (name) => {
    expect(SECRET_KEY_NAME.test(name)).toBe(false)
  })

  // A known over-match, kept on purpose: blanking a flag's value loses nothing secret.
  it.each(['isSecret', 'hasApiKey', 'showPassword'])('should also match the flag %s', (name) => {
    expect(SECRET_KEY_NAME.test(name)).toBe(true)
  })
})

describe('redactSecrets', () => {
  describe('when the text contains a The Graph gateway url with an api key in the path', () => {
    it('should redact the key segment', () => {
      const input = 'https://gateway-arbitrum.network.thegraph.com/api/SECRETKEY123/subgraphs/id/abc'
      expect(redactSecrets(input)).toBe('https://gateway-arbitrum.network.thegraph.com/api/<redacted>/subgraphs/id/abc')
    })
  })

  describe('when the text contains a The Graph deployments url with an api key in the path', () => {
    it('should redact the key segment', () => {
      expect(redactSecrets('https://gateway.thegraph.com/api/SECRETKEY123/deployments/id/Qm123')).toBe(
        'https://gateway.thegraph.com/api/<redacted>/deployments/id/Qm123'
      )
    })
  })

  describe('when the text contains credentials in a url', () => {
    it('should redact them', () => {
      expect(redactSecrets('connect failed: postgres://governance:hunter2@db.internal:5432/governance')).toBe(
        'connect failed: postgres://<redacted>@db.internal:5432/governance'
      )
    })

    it('should redact a password that holds "?" or "#"', () => {
      expect(redactSecrets('connect failed: postgres://user:pa?ss@db:5432/x')).toBe(
        'connect failed: postgres://<redacted>@db:5432/x'
      )
      expect(redactSecrets('connect failed: postgres://user:pa#ss@db/x')).toBe(
        'connect failed: postgres://<redacted>@db/x'
      )
      expect(redactSecrets('redis://:s3?t@h:6379')).toBe('redis://<redacted>@h:6379')
    })
  })

  describe('when the text contains a QuickNode or Ankr url', () => {
    it('should redact the token segment', () => {
      expect(redactSecrets('https://red-frosty-sun.quiknode.pro/0123456789abcdef0123456789abcdef/')).toBe(
        'https://red-frosty-sun.quiknode.pro/<redacted>/'
      )
      expect(redactSecrets('https://rpc.ankr.com/eth/0123456789abcdef0123456789abcdef')).toBe(
        'https://rpc.ankr.com/eth/<redacted>'
      )
    })
  })

  describe('when the text contains a Discord webhook url', () => {
    it('should redact the token', () => {
      expect(redactSecrets('POST https://discord.com/api/webhooks/123456789/abcDEF_-xyz failed')).toBe(
        'POST https://discord.com/api/webhooks/123456789/<redacted> failed'
      )
    })
  })

  describe('when the url carries a token without a password', () => {
    it('should redact it', () => {
      expect(redactSecrets('https://ghp_token123@github.com/org/repo')).toBe('https://<redacted>@github.com/org/repo')
    })
  })

  describe('when an "@" appears in the query or fragment of a url without credentials', () => {
    it('should keep the host', () => {
      expect(redactSecrets('GET https://gov.decentraland.org?email=a@b.com failed')).toBe(
        'GET https://gov.decentraland.org?email=<redacted email> failed'
      )
      expect(redactSecrets('GET https://gov.decentraland.org/profile#a@b failed')).toBe(
        'GET https://gov.decentraland.org/profile#a@b failed'
      )
    })
  })

  describe('when a query parameter name only ends in a secret word', () => {
    it('should redact its value', () => {
      expect(redactSecrets('https://api.test/?client_secret=s3&x-api-key=k3&auth=a3&page=2')).toBe(
        'https://api.test/?client_secret=<redacted>&x-api-key=<redacted>&auth=<redacted>&page=2'
      )
    })
  })

  describe('when the text has secret fields in quoted JSON', () => {
    it('should redact them and keep a token symbol', () => {
      expect(redactSecrets('{"apiKey":"abc","client_secret":"s","token":"MANA"}')).toBe(
        '{"apiKey":"<redacted>","client_secret":"<redacted>","token":"MANA"}'
      )
    })

    it('should redact camelCase secret fields', () => {
      expect(redactSecrets('{"clientSecret":"s","webhookSecret":"w","alchemyApiKey":"k","tokenSymbol":"MANA"}')).toBe(
        '{"clientSecret":"<redacted>","webhookSecret":"<redacted>","alchemyApiKey":"<redacted>","tokenSymbol":"MANA"}'
      )
    })
  })

  describe('when the text contains an apiKey query parameter', () => {
    it('should redact the parameter value', () => {
      expect(redactSecrets('https://score.snapshot.org/?apiKey=abc123&foo=bar')).toBe(
        'https://score.snapshot.org/?apiKey=<redacted>&foo=bar'
      )
    })
  })

  // ethers quotes the URL it called in SERVER_ERROR and TIMEOUT messages.
  describe('when the text contains an RPC url with the key in its path', () => {
    it('should redact an Alchemy key', () => {
      expect(
        redactSecrets('missing response (url="https://eth-mainnet.g.alchemy.com/v2/aBcDeFgHiJkLmNoPqRsTuVwXyZ012345")')
      ).toBe('missing response (url="https://eth-mainnet.g.alchemy.com/v2/<redacted>")')
    })

    it('should redact an Infura key', () => {
      expect(redactSecrets('https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef')).toBe(
        'https://mainnet.infura.io/v3/<redacted>'
      )
    })
  })

  describe('when the text contains a key or token query parameter', () => {
    it('should redact its value', () => {
      expect(redactSecrets('https://rpc.test/mainnet?key=s3cr3t&chain=1 and https://api.test?access_token=t0k3n')).toBe(
        'https://rpc.test/mainnet?key=<redacted>&chain=1 and https://api.test?access_token=<redacted>'
      )
    })
  })

  describe('when the text has a versioned path that is not a key', () => {
    it('should leave it alone', () => {
      expect(redactSecrets('GET https://api.test/v1/proposals/6a9d2bd4')).toBe(
        'GET https://api.test/v1/proposals/6a9d2bd4'
      )
    })
  })

  describe('when the text contains no secrets', () => {
    it('should return it unchanged', () => {
      expect(redactSecrets('some error without a url')).toBe('some error without a url')
    })
  })

  describe('when the text holds an email address', () => {
    it('should blank it, wherever it sits', () => {
      expect(redactSecrets('Invalid email jane.doe+dao@example.co.uk, try again')).toBe(
        'Invalid email <redacted email>, try again'
      )
      expect(redactSecrets('[{"message":"jane@example.com is already subscribed"}]')).toBe(
        '[{"message":"<redacted email> is already subscribed"}]'
      )
    })

    it('should blank every one of them', () => {
      expect(redactSecrets('to: a@example.com, b@example.org')).toBe('to: <redacted email>, <redacted email>')
    })
  })

  describe('when the "@" of an email address is URL-encoded', () => {
    it('should blank it too', () => {
      expect(redactSecrets('GET /subscribe?email=jane%40example.com failed')).toBe(
        'GET /subscribe?email=<redacted email> failed'
      )
    })
  })

  describe('when an email address sits in a URL-encoded url', () => {
    it('should blank it, though its separators are encoded too', () => {
      expect(
        redactSecrets(
          'next=https%3A%2F%2Fgovernance.decentraland.org%2Fprofile%3Faddress%3D0xabc%26email%3Djane%40example.com'
        )
      ).toBe('next=https%3A%2F%2Fgovernance.decentraland.org%2Fprofile%3Faddress%3D0xabc%26email%3D<redacted email>')
    })
  })

  // The pattern has to stay linear: this text reaches it from a public endpoint, and from errors quoting calldata.
  describe.each([
    ['a long run of hex, like calldata', `0x${'ab12'.repeat(50_000)}`],
    ['a long run of letters ending in an "@"', `${'a'.repeat(200_000)}@`],
    ['a long run of labels after an "@"', `a@${'a-'.repeat(100_000)}`],
    ['many short words with an "@" each', 'a@b '.repeat(50_000)],
    ['a long run of URL-encoded characters', '%41'.repeat(70_000)],
  ])('when the text is %s', (_name, text) => {
    it('should be done in well under a second', () => {
      const start = Date.now()
      redactSecrets(text)
      expect(Date.now() - start).toBeLessThan(500)
    })
  })

  describe('when the text holds an "@" that is not an email address', () => {
    it('should keep a package version', () => {
      expect(redactSecrets('at node_modules/rollbar@2.26.2/src/server/rollbar.js')).toBe(
        'at node_modules/rollbar@2.26.2/src/server/rollbar.js'
      )
    })

    it('should keep a scoped package and a mention', () => {
      expect(redactSecrets('Cannot find module @dcl/schemas, ask @gino')).toBe(
        'Cannot find module @dcl/schemas, ask @gino'
      )
    })

    it('should keep a wallet address', () => {
      const address = '0x7a3abf8897f31b56f09c6f69d074a393a905c1ac'
      expect(redactSecrets(`No profile for ${address}`)).toBe(`No profile for ${address}`)
    })
  })
})
