# Unlimited AI - Prime Gateway

**Unlimited AI** is a production-ready Anthropic-compatible AI gateway that provides unlimited access to Z.ai models through a secure, scalable, and feature-rich API proxy. This gateway allows you to use Anthropic-compatible clients with Z.ai models without any API key management hassles.

## ⚠️ Disclaimer – Educational Use Only

This project is published **for learning and educational purposes only**. It is a study project about API gateways, proxying, streaming and load balancing. It is **not** made to harm anyone, to abuse any service, or to break any rules.

- **Backend:** the main backend is the **Z.ai SDK / Z.ai API**, with credentials that **you** provide. The repo also has optional relay modules for DeepSeek and for an Ollama-compatible URL. They start only when you configure them. There is no hidden backend.
- **Your keys stay yours:** API keys and settings stay in your own local database, config file or environment variables. The gateway only sends them to the upstream endpoint that **you** configure.
- **No credential stealing:** the code does not collect, scrape, log to a third party, or share API keys, tokens or passwords. There is no hidden telemetry or key harvesting.
- **No warranty:** the software is provided "as is". You use it at your own risk and you are responsible for following the terms of service of any provider you connect it to.

If you do not agree with these points, do not use this project.

## 🚀 Features

### Core API
- **100% Anthropic Compatible**: Full compatibility with Anthropic Messages API
- **Streaming Support**: Real-time streaming with proper SSE event ordering
- **Model Registry**: Support for multiple Z.ai models (glm-5.4, glm-5.3, glm-5.2, glm-5.3-flash)
- **Tool Calling**: Complete support for Anthropic's tool use/tool_result blocks
- **Authentication**: Support for both `x-api-key` and `Authorization: Bearer` headers

### Advanced Features
- **Multi-Credential Pool**: Automatic rotation across multiple Z.ai credentials
- **Load Balancing**: Intelligent distribution across multiple Z.ai hosts
- **Failover Support**: Automatic retry and failover mechanisms
- **Rate Limiting**: Per-IP sliding window rate limiting
- **Security**: Bot protection, honeypot traps, and comprehensive security headers
- **Dashboard**: Beautiful web dashboard for monitoring and management

### Developer Experience
- **TypeScript**: Full TypeScript support with excellent type safety
- **Next.js 16**: Built with the latest Next.js App Router
- **Tailwind CSS**: Modern, responsive UI with Radix UI components
- **Prisma**: Type-safe database access with SQLite
- **Comprehensive Testing**: E2E tests, unit tests, and integration tests

## 🛠️ Technology Stack

- **Frontend**: Next.js 16, React 19, TypeScript, Tailwind CSS
- **Backend**: Next.js API Routes, TypeScript
- **Database**: SQLite with Prisma ORM
- **Authentication**: Session-based with cookie authentication
- **UI Components**: Radix UI with custom styling
- **Icons**: Lucide React
- **Styling**: Tailwind CSS with CSS variables for theming
- **Charts**: Recharts for dashboard analytics
- **Forms**: React Hook Form with Zod validation

## 📦 Installation

### Prerequisites
- Node.js 18+ 
- npm or yarn
- Z.ai API credentials (optional - gateway can work without them)

### Quick Start

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd unlimited-ai
   ```

2. **Install dependencies**
   ```bash
   npm install
   # or
   yarn install
   ```

3. **Set up environment variables**
   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

4. **Initialize the database**
   ```bash
   npm run db:generate
   npm run db:push
   ```

5. **Start the development server**
   ```bash
   npm run dev
   ```

The gateway will be available at `http://localhost:3000`

## 🔧 Configuration

### Environment Variables

```env
# Database
DATABASE_URL="file:./db/custom.db"

# Admin Dashboard (optional)
ADMIN_PASSWORD="your-secure-password"

# Z.ai Configuration (optional)
# The gateway can work without these if you have .z-ai-config file
ZAI_API_KEY="your_zai_api_key"
ZAI_BASE_URL="https://api.z.ai"

# Rate Limiting (optional)
API_RATE_LIMIT_PER_MINUTE=120
DASHBOARD_RATE_LIMIT_PER_MINUTE=90
```

### Z.ai SDK Configuration

The gateway automatically discovers Z.ai credentials from:

1. **Project Directory**: `./.z-ai-config`
2. **Home Directory**: `~/.z-ai-config`
3. **System Directory**: `/etc/.z-ai-config`

Configuration format:
```json
{
  "apiKey": "your_zai_api_key",
  "baseUrl": "https://api.z.ai"
}
```

### Multi-Credential Setup

You can add multiple Z.ai credentials through the dashboard or by setting the upstream keys:

```bash
# In dashboard settings or environment
UPSTREAM_KEYS="apiKey1|baseUrl1
apiKey2|baseUrl2
apiKey3"
```

## 🌐 Usage

### Using with Anthropic-Compatible Clients

#### Claude Code
```bash
export ANTHROPIC_BASE_URL=http://localhost:3000
export ANTHROPIC_API_KEY=your_gateway_key
```

#### Python SDK
```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://localhost:3000",
    api_key="your_gateway_key"
)

response = client.messages.create(
    model="claude-3-sonnet-20240229",
    max_tokens=1000,
    messages=[
        {"role": "user", "content": "Hello, world!"}
    ]
)
```

#### JavaScript/Node.js
```javascript
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  baseURL: 'http://localhost:3000',
  apiKey: 'your_gateway_key'
});

const response = await client.messages.create({
  model: 'claude-3-sonnet-20240229',
  max_tokens: 1000,
  messages: [
    { role: 'user', content: 'Hello, world!' }
  ]
});
```

### Gateway API Endpoints

#### Create API Key
```bash
curl -X POST http://localhost:3000/api/keys \
  -H "Content-Type: application/json" \
  -d '{"name": "My Key", "plan": "free"}'
```

#### Use the Gateway
```bash
curl -X POST http://localhost:3000/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: your_gateway_key" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-sonnet-20240229",
    "max_tokens": 1000,
    "messages": [
      {"role": "user", "content": "Hello, world!"}
    ]
  }'
```

## 📊 Dashboard Features

The web dashboard provides:

- **Overview**: Usage statistics, per-model charts, latency metrics
- **API Keys**: Create, revoke, and manage API keys with usage statistics
- **Logs**: View last 200 requests with detailed information
- **Models**: Configure and manage available models
- **Settings**: Configure gateway settings including custom base URLs
- **Security**: Monitor security events and bot protection

## 🔒 Security Features

- **Rate Limiting**: Per-IP sliding window limits
- **Bot Protection**: Blocks known scrapers and exploit tools
- **Honeypot**: Traps common attack paths
- **Security Headers**: Comprehensive security headers including CSP, HSTS
- **Authentication**: Secure session-based authentication
- **Input Validation**: Strict input validation and sanitization

## 🔄 Load Balancing & Failover

The gateway includes:

- **Multi-Credential Rotation**: Automatic rotation across Z.ai credentials
- **Host Load Balancing**: Distribution across multiple Z.ai hosts
- **Automatic Failover**: Instant retry on healthy hosts
- **Health Monitoring**: Real-time health tracking
- **Cooldown Management**: Intelligent cooldown after failures

## 🧪 Testing

### Run Tests
```bash
# Run all tests
npm test

# Run E2E tests
npm run test:e2e

# Run specific test files
npm run test:credentials
npm run test:resilience
```

### Manual Testing
```bash
# Test API connectivity
npm run test:catalog

# Test SDK functionality
npm run test:sdk

# Test resilience
npm run test:resilience
```

## 📈 Performance

- **Streaming**: Real-time streaming with sub-2s response times
- **Concurrent Requests**: Supports hundreds of concurrent requests
- **Memory Efficient**: Optimized for memory usage
- **Caching**: Intelligent caching for frequently accessed data

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Z.ai](https://z.ai) - For providing the underlying AI models
- [Anthropic](https://anthropic.com) - For the excellent API design
- [Next.js](https://nextjs.org) - For the amazing framework
- [Tailwind CSS](https://tailwindcss.com) - For the utility-first CSS framework

## 📞 Support

- **Documentation**: Check the [docs](docs) folder for detailed guides
- **Issues**: Report bugs and request features on [GitHub Issues](issues)
- **Discussions**: Join discussions on [GitHub Discussions](discussions)

---

**Unlimited AI** - Breaking barriers to AI access, one API at a time. 🚀