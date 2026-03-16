// Script to drop old public_url index from products collection
// Run this once: node scripts/drop-old-product-index.js

const { MongoClient } = require('mongodb');

const uri = 'mongodb://localhost:27017/miskbd';

async function dropOldIndex() {
  const client = new MongoClient(uri);
  
  try {
    await client.connect();
    const db = client.db('miskbd');
    const collection = db.collection('products');
    
    // Drop the old public_url index
    try {
      await collection.dropIndex('public_url_1');
      console.log('✅ Successfully dropped public_url_1 index');
    } catch (error) {
      if (error.codeName === 'IndexNotFound') {
        console.log('ℹ️  Index public_url_1 does not exist (already removed)');
      } else {
        throw error;
      }
    }
    
    // Also check for sku index if it exists (old schema)
    try {
      await collection.dropIndex('sku_1');
      console.log('✅ Successfully dropped sku_1 index');
    } catch (error) {
      if (error.codeName === 'IndexNotFound') {
        console.log('ℹ️  Index sku_1 does not exist (already removed)');
      } else {
        throw error;
      }
    }
    
    // List remaining indexes
    const indexes = await collection.indexes();
    console.log('\n📋 Current indexes:');
    indexes.forEach(index => {
      console.log(`  - ${index.name}: ${JSON.stringify(index.key)}`);
    });
    
  } catch (error) {
    console.error('❌ Error:', error);
    process.exit(1);
  } finally {
    await client.close();
  }
}

dropOldIndex();


