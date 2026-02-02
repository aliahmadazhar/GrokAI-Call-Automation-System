

const { execSync } = require('child_process');
const fs = require('fs');
const readline = require('readline');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

function question(query) {
  return new Promise(resolve => rl.question(query, resolve));
}

async function checkRedis() {
  console.log('\n🔍 Checking Redis connection...');
  try {
    const { createClient } = require('redis');
    const client = createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      socket: {
        reconnectStrategy: false,
      },
    });
    
    await client.connect();
    await client.ping();
    await client.quit();
    
    console.log('✅ Redis is running and accessible!');
    return true;
  } catch (error) {
    console.log('❌ Redis is not running or not accessible');
    console.log(`   Error: ${error.message}`);
    return false;
  }
}

async function updateEnvFile(config) {
  console.log('\n📝 Updating .env file...');
  
  let envContent = '';
  if (fs.existsSync('.env')) {
    envContent = fs.readFileSync('.env', 'utf8');
  } else if (fs.existsSync('env.example')) {
    envContent = fs.readFileSync('env.example', 'utf8');
  }

  // Update or add each config value
  for (const [key, value] of Object.entries(config)) {
    if (value) {
      const regex = new RegExp(`^${key}=.*$`, 'm');
      if (regex.test(envContent)) {
        envContent = envContent.replace(regex, `${key}=${value}`);
      } else {
        envContent += `\n${key}=${value}`;
      }
    }
  }

  fs.writeFileSync('.env', envContent);
  console.log('✅ .env file updated!');
}

async function main() {
  console.log('='.repeat(60));
  console.log('🎉 Twilio Integration Setup');
  console.log('='.repeat(60));

  // Check if dependencies are installed
  console.log('\n📦 Checking dependencies...');
  try {
    require('redis');
    require('twilio');
    console.log('✅ Dependencies are installed!');
  } catch (error) {
    console.log('⚠️  Dependencies not found. Installing...');
    try {
      execSync('npm install', { stdio: 'inherit' });
      console.log('✅ Dependencies installed!');
    } catch (error) {
      console.error('❌ Failed to install dependencies');
      process.exit(1);
    }
  }

  // Check Redis
  const redisRunning = await checkRedis();
  
  if (!redisRunning) {
    console.log('\n📋 Redis Setup Instructions:');
    console.log('\nWindows:');
    console.log('  choco install redis-64');
    console.log('  Or download from: https://github.com/microsoftarchive/redis/releases');
    console.log('\nMac:');
    console.log('  brew install redis');
    console.log('  brew services start redis');
    console.log('\nLinux:');
    console.log('  sudo apt-get install redis-server');
    console.log('  sudo systemctl start redis');
    console.log('\nCloud Redis:');
    console.log('  - Redis Cloud: https://redis.com/cloud/');
    console.log('  - Upstash: https://upstash.com/');
    console.log('\n⚠️  The system will fall back to in-memory storage without Redis.');
    console.log('    (This is fine for testing, but not recommended for production)');
  }

  // Collect Twilio configuration
  console.log('\n' + '='.repeat(60));
  console.log('📞 Twilio Configuration');
  console.log('='.repeat(60));
  console.log('\nGet your credentials from: https://console.twilio.com/\n');

  const config = {};

  config.PUBLIC_URL = await question('Public URL (e.g., https://abc123.ngrok.io): ');
  config.TWILIO_ACCOUNT_SID = await question('Twilio Account SID: ');
  config.TWILIO_AUTH_TOKEN = await question('Twilio Auth Token: ');
  config.TWILIO_PHONE_NUMBER = await question('Twilio Phone Number (e.g., +1234567890): ');
  
  if (!redisRunning) {
    const useCloudRedis = await question('\nUse cloud Redis? (y/n): ');
    if (useCloudRedis.toLowerCase() === 'y') {
      config.REDIS_URL = await question('Redis URL (e.g., redis://username:password@host:port): ');
    }
  }

  // Update .env file
  await updateEnvFile(config);

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('✅ Setup Complete!');
  console.log('='.repeat(60));
  console.log('\n📋 Next Steps:');
  console.log('\n1. Configure Twilio Webhook:');
  console.log(`   Go to: https://console.twilio.com/`);
  console.log(`   Phone Numbers → Your Number → Voice & Fax`);
  console.log(`   Set "A CALL COMES IN" to: ${config.PUBLIC_URL}/twilio/voice`);
  console.log('\n2. Start the server:');
  console.log('   npm start');
  console.log('\n3. Test by calling your Twilio number!');
  console.log('\n📖 For more details, see TWILIO_SETUP.md');
  console.log('='.repeat(60));

  rl.close();
}

main().catch(error => {
  console.error('\n❌ Setup failed:', error.message);
  rl.close();
  process.exit(1);
});
