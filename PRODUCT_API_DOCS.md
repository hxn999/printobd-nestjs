# Product API Documentation - Editing Products

## Overview

This document explains how to edit products using the Misk BD Backend API, with special focus on image handling.

## Quick Reference

| Action | Method | Endpoint | Content-Type |
|--------|--------|----------|--------------|
| Update product (no images) | `PATCH` | `/products/update?id={id}` | `application/json` |
| Update product (with images) | `PATCH` | `/products/update?id={id}` | `multipart/form-data` |
| Get single product | `GET` | `/products/single?id={id}` | - |
| Get all products | `GET` | `/products?page=1&limit=10` | - |
| Delete product | `DELETE` | `/products?id={id}` | - |

## Authentication

All product editing endpoints require:
- **Authentication**: Valid JWT token (admin role required)
- **Authorization**: Admin permissions via CASL abilities

Include the access token in cookies (automatically sent by browser) or as a Bearer token.

---

## Update Product Endpoint

### Endpoint
```
PATCH /products/update?id={productId}
```

### Headers

**For JSON updates (no images):**
```
Content-Type: application/json
Cookie: accessToken={your-jwt-token}
```

**For updates with images:**
```
Content-Type: multipart/form-data
Cookie: accessToken={your-jwt-token}
```

### Query Parameters
- `id` (required): Product ID (MongoDB ObjectId) or product slug

### Request Body

All fields are **optional** - only include fields you want to update.

#### JSON Format (for updates without images)

```json
{
  "title": "Updated Product Title",
  "description": "Updated product description",
  "tags": ["tag1", "tag2", "tag3"],
  "category": "category-object-id",
  "base_price": 999.99,
  "top_image_index": 0,
  "hover_image_index": 1,
  "lastingTime": 24,
  "smellProjection": "Moderate",
  "options": [
    {
      "name": "Size",
      "values": ["S", "M", "L", "XL"]
    },
    {
      "name": "Color",
      "values": ["Red", "Blue", "Green"]
    }
  ],
  "variants": [
    {
      "_id": "variant-object-id",
      "sku": "PROD-SM-RED",
      "price": 899.99,
      "stock": 50,
      "options": {
        "Size": "S",
        "Color": "Red"
      }
    }
  ]
}
```

#### Form-Data Format (for updates with images)

When uploading images, use `multipart/form-data`:

**Form Fields:**
- `images` (file, multiple): New image files to upload (max 10 files)
- `title` (string, optional): Product title
- `description` (string, optional): Product description
- `tags` (JSON string, optional): Array of tags as JSON string, e.g., `["tag1", "tag2"]`
- `category` (string, optional): Category ObjectId
- `base_price` (number, optional): Base price
- `top_image_index` (number, optional): Index of main image
- `hover_image_index` (number, optional): Index of hover image
- `lastingTime` (number, optional): Lasting time in hours
- `smellProjection` (string, optional): Smell projection
- `options` (JSON string, optional): Options array as JSON string
- `variants` (JSON string, optional): Variants array as JSON string

**Note**: Complex fields like `tags`, `options`, and `variants` should be sent as JSON strings when using form-data.

### Field Descriptions

#### Basic Fields
- `title` (string, max 200 chars): Product title
- `description` (string, max 2000 chars): Product description
- `tags` (array of strings): Product tags
- `category` (MongoDB ObjectId): Category ID
- `base_price` (number, min 0): Base/display price

#### Image Fields
- `images` (files, multipart/form-data only): New image files to upload (max 10 files). New images are appended to existing images.
- `delete_image_indices` (array of integers): Array of image indices to delete (0-based). Images are deleted from Cloudinary and removed from the `images_url` array.
- `top_image_index` (integer, min 0): Index of the main display image in `images_url` array
- `hover_image_index` (integer, min 0, optional): Index of the hover image in `images_url` array

**Note**: 
- When uploading new images via form-data, they are appended to the existing `images_url` array
- When deleting images, indices are automatically adjusted if `top_image_index` or `hover_image_index` reference deleted images
- Image indices must be within the bounds of the total images (existing + newly uploaded - deleted)
- You can upload up to 10 images per request
- Deleted images are permanently removed from Cloudinary storage

#### Product-Specific Fields
- `lastingTime` (number, min 0): Duration in hours (for perfumes)
- `smellProjection` (string, max 100 chars): Smell projection description

#### Options
- `options` (array): Product option definitions
  - `name` (string): Option name (e.g., "Size", "Color")
  - `values` (array of strings): Available values for this option

#### Variants
- `variants` (array): Update existing product variants
  - `_id` (required): Variant MongoDB ObjectId
  - `sku` (string, optional): SKU code
  - `price` (number, min 0, optional): Variant price
  - `stock` (number, min 0, optional): Stock quantity
  - `options` (object, optional): Variant-specific options (e.g., `{"Size": "M", "Color": "Blue"}`)

### Response

**Success (200 OK)**
```json
{
  "message": "Product updated successfully",
  "product": {
    "_id": "product-id",
    "title": "Updated Product Title",
    "description": "Updated description",
    "images_url": [
      "https://cloudinary.com/image1.jpg",
      "https://cloudinary.com/image2.jpg"
    ],
    "top_image_index": 0,
    "hover_image_index": 1,
    "base_price": 999.99,
    "variants": [
      {
        "_id": "variant-id",
        "sku": "PROD-SM-RED",
        "price": 899.99,
        "stock": 50,
        "options": {
          "Size": "S",
          "Color": "Red"
        }
      }
    ],
    // ... other product fields
  }
}
```

**Error (404 Not Found)**
```json
{
  "statusCode": 404,
  "message": "Product not found"
}
```

**Error (403 Forbidden)**
```json
{
  "statusCode": 403,
  "message": "Access denied by CASL"
}
```

---

## Image Management

### Uploading New Images

✅ **The update endpoint now supports uploading new images!**

You can upload new images using `multipart/form-data` format. New images will be appended to the existing `images_url` array.

### Working with Existing Images

#### Get Current Product Images
```http
GET /products/single?id={productId}
```

Response includes:
```json
{
  "images_url": [
    "https://res.cloudinary.com/.../image1.jpg",
    "https://res.cloudinary.com/.../image2.jpg",
    "https://res.cloudinary.com/.../image3.jpg"
  ],
  "top_image_index": 0,
  "hover_image_index": 1
}
```

#### Change Main Display Image
```json
{
  "top_image_index": 2
}
```
This sets the 3rd image (index 2) as the main display image.

#### Change Hover Image
```json
{
  "hover_image_index": 0
}
```
This sets the 1st image (index 0) as the hover image.

#### Remove Hover Image
```json
{
  "hover_image_index": null
}
```

#### Delete Specific Images

Delete images by providing their indices (0-based):

```json
{
  "delete_image_indices": [1, 3]
}
```

This will:
- Delete images at indices 1 and 3 from Cloudinary
- Remove them from the `images_url` array
- Automatically adjust `top_image_index` and `hover_image_index` if they reference deleted images

**Example**: If you have 5 images (indices 0-4) and delete index 1:
- Images at indices 2, 3, 4 shift to 1, 2, 3
- If `top_image_index` was 2, it becomes 1
- If `hover_image_index` was 1 (the deleted image), it becomes `undefined`

---

## Examples

### Example 1: Update Basic Product Info

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "title": "Premium Perfume - Updated",
    "description": "Updated description with new details",
    "base_price": 1299.99
  }'
```

### Example 2: Update Image Indices

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "top_image_index": 1,
    "hover_image_index": 2
  }'
```

### Example 2b: Upload New Images

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Cookie: accessToken=your-jwt-token" \
  -F "images=@/path/to/image1.jpg" \
  -F "images=@/path/to/image2.jpg" \
  -F "title=Updated Product with New Images" \
  -F "top_image_index=0" \
  -F "hover_image_index=1"
```

**Note**: When uploading images, new images are appended to existing ones. Adjust `top_image_index` and `hover_image_index` accordingly.

### Example 2c: Delete Specific Images

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "delete_image_indices": [1, 3]
  }'
```

This deletes images at indices 1 and 3 from both the database and Cloudinary.

### Example 2d: Delete and Upload Images in One Request

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Cookie: accessToken=your-jwt-token" \
  -F "images=@/path/to/new-image.jpg" \
  -F "delete_image_indices=[0,2]" \
  -F "top_image_index=0"
```

This will:
1. Delete images at indices 0 and 2
2. Upload a new image (appended to remaining images)
3. Set the first remaining image as the main image

### Example 3: Update Product Variants

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "variants": [
      {
        "_id": "variant-id-1",
        "price": 899.99,
        "stock": 25
      },
      {
        "_id": "variant-id-2",
        "sku": "PROD-L-BLUE",
        "price": 1099.99,
        "stock": 10,
        "options": {
          "Size": "L",
          "Color": "Blue"
        }
      }
    ]
  }'
```

### Example 4: Update Tags and Category

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "tags": ["perfume", "premium", "new-arrival"],
    "category": "category-object-id-here"
  }'
```

### Example 5: Complete Update

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "title": "Updated Product Name",
    "description": "New description",
    "base_price": 1499.99,
    "top_image_index": 0,
    "hover_image_index": 1,
    "tags": ["tag1", "tag2"],
    "lastingTime": 48,
    "smellProjection": "Strong",
    "variants": [
      {
        "_id": "variant-id",
        "price": 1299.99,
        "stock": 30
      }
    ]
  }'
```

### Example 6: Delete Images

```bash
curl -X PATCH "http://localhost:3005/products/update?id=507f1f77bcf86cd799439011" \
  -H "Content-Type: application/json" \
  -H "Cookie: accessToken=your-jwt-token" \
  -d '{
    "delete_image_indices": [0, 2, 4]
  }'
```

Deletes images at indices 0, 2, and 4. The remaining images are re-indexed automatically.

---

## JavaScript/TypeScript Examples

### Using Fetch API

```javascript
async function updateProduct(productId, updateData) {
  const response = await fetch(
    `http://localhost:3005/products/update?id=${productId}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include', // Include cookies
      body: JSON.stringify(updateData),
    }
  );

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }

  return await response.json();
}

// Usage - Update fields
updateProduct('507f1f77bcf86cd799439011', {
  title: 'Updated Title',
  top_image_index: 1,
  hover_image_index: 2,
});

// Usage - Delete images
updateProduct('507f1f77bcf86cd799439011', {
  delete_image_indices: [1, 3], // Delete images at indices 1 and 3
});
```

### Using Axios

#### JSON Update (No Images)
```javascript
import axios from 'axios';

async function updateProduct(productId, updateData) {
  const response = await axios.patch(
    `http://localhost:3005/products/update?id=${productId}`,
    updateData,
    {
      withCredentials: true, // Include cookies
    }
  );
  return response.data;
}

// Usage
updateProduct('507f1f77bcf86cd799439011', {
  title: 'Updated Title',
  base_price: 999.99,
});
```

#### Form-Data Update (With Images)
```javascript
import axios from 'axios';
import FormData from 'form-data';

async function updateProductWithImages(productId, updateData, imageFiles) {
  const formData = new FormData();
  
  // Add image files
  if (imageFiles && imageFiles.length > 0) {
    imageFiles.forEach((file) => {
      formData.append('images', file);
    });
  }
  
  // Add other fields
  Object.keys(updateData).forEach((key) => {
    const value = updateData[key];
    if (value !== undefined && value !== null) {
      // Stringify arrays and objects for form-data
      if (Array.isArray(value) || typeof value === 'object') {
        formData.append(key, JSON.stringify(value));
      } else {
        formData.append(key, value);
      }
    }
  });

  const response = await axios.patch(
    `http://localhost:3005/products/update?id=${productId}`,
    formData,
    {
      headers: formData.getHeaders(),
      withCredentials: true,
    }
  );
  return response.data;
}

// Usage
const imageFiles = [
  document.getElementById('file1').files[0],
  document.getElementById('file2').files[0],
];

updateProductWithImages('507f1f77bcf86cd799439011', {
  title: 'Updated Title',
  top_image_index: 0,
  tags: ['tag1', 'tag2'], // Will be stringified automatically
}, imageFiles);
```

---

## Image Upload Workflow

### Adding New Images

1. **Upload images via form-data**: Include image files in the `images` field
2. **Images are appended**: New images are added to the end of the existing `images_url` array
3. **Update indices**: After uploading, adjust `top_image_index` and `hover_image_index` if needed

### Example: Upload and Set New Main Image

```javascript
// Step 1: Upload new images
const formData = new FormData();
formData.append('images', newImageFile1);
formData.append('images', newImageFile2);

// Get current product to know current image count
const currentProduct = await fetch(`/products/single?id=${productId}`).then(r => r.json());
const currentImageCount = currentProduct.images_url.length;

// Step 2: Upload images (they'll be appended)
await updateProductWithImages(productId, {}, [newImageFile1, newImageFile2]);

// Step 3: Set the first new image as main (index = currentImageCount)
await updateProduct(productId, {
  top_image_index: currentImageCount, // First new image
  hover_image_index: currentImageCount + 1, // Second new image
});
```

---

## Related Endpoints

### Get Single Product
```
GET /products/single?id={productId}
```
Returns full product details including all images.

### Get All Products
```
GET /products?page=1&limit=10
```
Returns paginated list of products.

### Search Products
```
GET /products/search?text=search+term
```
Search products by text.

### Delete Product
```
DELETE /products?id={productId}
```
⚠️ Requires admin authentication.

---

## Error Codes

| Status Code | Description |
|------------|-------------|
| 200 | Success |
| 400 | Bad Request (invalid data) |
| 401 | Unauthorized (missing/invalid token) |
| 403 | Forbidden (insufficient permissions) |
| 404 | Product not found |
| 500 | Internal server error |

---

## Image Handling Best Practices

### Uploading Images

1. **Format**: Use `multipart/form-data` when uploading images
2. **Multiple Images**: You can upload up to 10 images per request
3. **Appending**: New images are always appended to existing ones (not replaced)
4. **File Types**: Supported image formats (depends on Cloudinary config, typically: JPG, PNG, WebP, etc.)
5. **File Size**: Check Cloudinary limits (typically 10MB per file)

### Deleting Images

1. **Indices**: Use 0-based indices to specify which images to delete
2. **Multiple Deletion**: You can delete multiple images in one request by providing an array of indices
3. **Automatic Adjustment**: Image indices (`top_image_index`, `hover_image_index`) are automatically adjusted when images are deleted
4. **Permanent**: Deleted images are permanently removed from Cloudinary storage
5. **Validation**: Invalid indices will result in a 400 Bad Request error

### Image Management Workflow

**Recommended workflow for replacing images:**

```javascript
// 1. Delete old images
await updateProduct(productId, {
  delete_image_indices: [0, 1], // Delete old images
});

// 2. Upload new images
const formData = new FormData();
formData.append('images', newImage1);
formData.append('images', newImage2);

await fetch(`/products/update?id=${productId}`, {
  method: 'PATCH',
  body: formData,
  credentials: 'include',
});

// 3. Set new main/hover images
const product = await fetch(`/products/single?id=${productId}`).then(r => r.json());
const newImageCount = product.images_url.length;
await updateProduct(productId, {
  top_image_index: newImageCount - 2, // Second to last image
  hover_image_index: newImageCount - 1, // Last image
});
```

### Managing Image Indices

- `top_image_index`: The main product image displayed in listings
- `hover_image_index`: Optional image shown on hover (for product galleries)
- Indices are 0-based (first image = 0, second = 1, etc.)
- After uploading new images, recalculate indices based on total image count

### Example: Complete Image Update Workflow

```javascript
// 1. Get current product
const product = await fetch(`/products/single?id=${productId}`).then(r => r.json());
const currentImageCount = product.images_url.length;

// 2. Upload new images
const formData = new FormData();
formData.append('images', file1);
formData.append('images', file2);

await fetch(`/products/update?id=${productId}`, {
  method: 'PATCH',
  body: formData,
  credentials: 'include',
});

// 3. Set new images as main/hover
// New images start at index = currentImageCount
await fetch(`/products/update?id=${productId}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    top_image_index: currentImageCount, // First new image
    hover_image_index: currentImageCount + 1, // Second new image
  }),
  credentials: 'include',
});
```

## Notes

1. **Partial Updates**: Only send fields you want to update. Omitted fields remain unchanged.
2. **Image Indices**: Ensure `top_image_index` and `hover_image_index` are within bounds of the total `images_url` array (existing + newly uploaded - deleted).
3. **Image Deletion**: When deleting images, indices are automatically adjusted. If `top_image_index` or `hover_image_index` reference a deleted image, they are adjusted or set to `undefined`.
4. **Variant Updates**: When updating variants, you must include the `_id` field for each variant.
5. **Base Price**: If variants are updated, the `base_price` is automatically recalculated to the minimum variant price.
6. **Image URLs**: Images are stored in Cloudinary. The `images_url` array contains full Cloudinary URLs.
7. **Form-Data Parsing**: When using form-data, complex fields (arrays, objects) should be sent as JSON strings.
8. **Image Management**: You can delete specific images using `delete_image_indices` and upload new ones in the same request. Deletion happens before upload, so new images are appended to the remaining images.

