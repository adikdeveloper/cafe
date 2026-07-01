const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const dbModule = require('./database');
const isPg = dbModule.type === 'pg';

const app = express();
const PORT = process.env.PORT || 5000;

const quoteColumn = (name) => (isPg ? `"${name}"` : name);
const returningId = () => (isPg ? ' RETURNING id' : '');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const sendTelegramMessage = (message) => {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_id: TELEGRAM_CHAT_ID,
            text: message,
            parse_mode: 'HTML'
        })
    }).catch((err) => console.error('Telegram bot error:', err.message));
};

const handleError = (res, err) => {
    console.error(err);
    res.status(500).json({ error: err.message });
};

app.use(cors());
app.use(express.json());

let uploadToStorage;

if (isPg && process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
    const upload = multer({ storage: multer.memoryStorage() });

    uploadToStorage = async (file) => {
        if (!file) return null;

        const safeOriginalName = file.originalname.replace(/\s+/g, '_');
        const fileName = `${Date.now()}_${safeOriginalName}`;
        const { error } = await supabase.storage
            .from('products')
            .upload(fileName, file.buffer, { contentType: file.mimetype });

        if (error) {
            console.error('Supabase upload error:', error.message);
            return null;
        }

        const { data } = supabase.storage.from('products').getPublicUrl(fileName);
        return data.publicUrl;
    };

    app.set('upload', upload.single('image'));
    console.log('Supabase Storage connected.');
} else {
    const uploadDir = path.join(__dirname, 'public/uploads');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

    app.use('/uploads', express.static(uploadDir));

    const diskStorage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, uploadDir),
        filename: (req, file, cb) => cb(null, Date.now() + path.extname(file.originalname))
    });
    const upload = multer({ storage: diskStorage });

    uploadToStorage = async (file) => {
        if (!file) return null;
        return `/uploads/${file.filename}`;
    };

    app.set('upload', upload.single('image'));
}

const dbQuery = (sql, params = []) => {
    if (isPg) {
        let index = 0;
        const pgSql = sql.replace(/\?/g, () => `$${++index}`);
        return dbModule.query(pgSql, params);
    }

    const db = dbModule.db;
    return new Promise((resolve, reject) => {
        if (sql.trim().toUpperCase().startsWith('SELECT')) {
            db.all(sql, params, (err, rows) => {
                if (err) return reject(err);
                resolve({ rows, rowCount: rows.length });
            });
            return;
        }

        db.run(sql, params, function runCallback(err) {
            if (err) return reject(err);
            resolve({
                rows: [{ id: this.lastID }],
                rowCount: this.changes,
                lastID: this.lastID
            });
        });
    });
};

app.get('/api/health', (req, res) => {
    res.json({ ok: true, database: isPg ? 'postgres' : 'sqlite' });
});

app.get('/api/products', async (req, res) => {
    try {
        const result = await dbQuery('SELECT * FROM Products ORDER BY id ASC');
        res.json(result.rows);
    } catch (err) {
        handleError(res, err);
    }
});

app.post('/api/products', (req, res, next) => {
    app.get('upload')(req, res, next);
}, async (req, res) => {
    try {
        const { name, description, price, status, isTop } = req.body;
        const imageUrl = await uploadToStorage(req.file);
        const isTopVal = isTop === 'true' || isTop === true ? (isPg ? true : 1) : (isPg ? false : 0);
        const sql = `INSERT INTO Products (name, description, price, image, status, ${quoteColumn('isTop')}) VALUES (?, ?, ?, ?, ?, ?)${returningId()}`;
        const result = await dbQuery(sql, [name, description, price, imageUrl, status || 'Mavjud', isTopVal]);

        res.json({
            id: result.lastID || result.rows[0]?.id,
            name,
            description,
            price,
            image: imageUrl,
            status: status || 'Mavjud',
            isTop: isTopVal
        });
    } catch (err) {
        handleError(res, err);
    }
});

app.put('/api/products/:id', (req, res, next) => {
    app.get('upload')(req, res, next);
}, async (req, res) => {
    try {
        const { id } = req.params;
        const { name, description, price, status, isTop } = req.body;
        const imageUrl = req.file ? await uploadToStorage(req.file) : null;
        const isTopVal = isTop === 'true' || isTop === true ? (isPg ? true : 1) : (isPg ? false : 0);

        const fields = [
            'name=?',
            'description=?',
            'price=?',
            'status=?',
            `${quoteColumn('isTop')}=?`
        ];
        const params = [name, description, price, status, isTopVal];

        if (imageUrl) {
            fields.splice(3, 0, 'image=?');
            params.splice(3, 0, imageUrl);
        }

        params.push(id);
        const result = await dbQuery(`UPDATE Products SET ${fields.join(', ')} WHERE id=?`, params);
        res.json({ updated: result.rowCount || 0 });
    } catch (err) {
        handleError(res, err);
    }
});

app.delete('/api/products/:id', async (req, res) => {
    try {
        const result = await dbQuery('DELETE FROM Products WHERE id=?', [req.params.id]);
        res.json({ deleted: result.rowCount || 0 });
    } catch (err) {
        handleError(res, err);
    }
});

app.get('/api/orders', async (req, res) => {
    try {
        const ordersResult = await dbQuery(`SELECT * FROM Orders ORDER BY ${quoteColumn('createdAt')} DESC`);
        const itemsResult = await dbQuery('SELECT * FROM OrderItems');
        const productsResult = await dbQuery('SELECT id, name FROM Products');

        const ordersWithItems = ordersResult.rows.map((order) => {
            const orderItems = itemsResult.rows
                .filter((item) => item.orderId === order.id)
                .map((item) => {
                    const product = productsResult.rows.find((p) => p.id === item.productId);
                    return { ...item, productName: product ? product.name : "Noma'lum mahsulot" };
                });

            return { ...order, items: orderItems };
        });

        res.json(ordersWithItems);
    } catch (err) {
        handleError(res, err);
    }
});

app.post('/api/orders', async (req, res) => {
    try {
        const { customerName, phone, deliveryType, address, paymentType, totalAmount, items } = req.body;
        const sql = `INSERT INTO Orders (${quoteColumn('customerName')}, phone, ${quoteColumn('deliveryType')}, address, ${quoteColumn('paymentType')}, ${quoteColumn('totalAmount')}) VALUES (?, ?, ?, ?, ?, ?)${returningId()}`;
        const result = await dbQuery(sql, [customerName, phone, deliveryType, address, paymentType, totalAmount]);
        const orderId = result.lastID || result.rows[0]?.id;

        if (items && items.length > 0) {
            for (const item of items) {
                await dbQuery(
                    `INSERT INTO OrderItems (${quoteColumn('orderId')}, ${quoteColumn('productId')}, quantity, price) VALUES (?, ?, ?, ?)`,
                    [orderId, item.productId, item.quantity, item.price]
                );
            }

            const productsResult = await dbQuery('SELECT id, name FROM Products');
            const orderDetails = items.map((item) => {
                const product = productsResult.rows.find((p) => p.id === item.productId);
                return `- ${product ? product.name : 'Taom'} x ${item.quantity} ta - ${item.price} so'm`;
            }).join('\n');

            sendTelegramMessage(`
<b>YANGI BUYURTMA #${orderId}</b>

<b>Mijoz:</b> ${customerName}
<b>Tel:</b> ${phone}
<b>Tur:</b> ${deliveryType}
<b>Manzil:</b> ${address || '-'}
<b>To'lov turi:</b> ${paymentType}

<b>Buyurtmalar:</b>
${orderDetails}

<b>Umumiy summa:</b> ${totalAmount} so'm`);
        } else {
            sendTelegramMessage(`<b>YANGI BUYURTMA #${orderId}</b>\n${customerName}\n${phone}\n${totalAmount} so'm`);
        }

        res.json({ orderId, status: 'Kutilmoqda' });
    } catch (err) {
        handleError(res, err);
    }
});

app.put('/api/orders/:id/status', async (req, res) => {
    try {
        const result = await dbQuery('UPDATE Orders SET status=? WHERE id=?', [req.body.status, req.params.id]);
        res.json({ updated: result.rowCount || 0 });
    } catch (err) {
        handleError(res, err);
    }
});

app.get('/api/stats', async (req, res) => {
    try {
        const [total, pending, revenue, products] = await Promise.all([
            dbQuery('SELECT COUNT(*) as total FROM Orders'),
            dbQuery("SELECT COUNT(*) as pending FROM Orders WHERE status='Kutilmoqda'"),
            dbQuery(`SELECT SUM(${quoteColumn('totalAmount')}) as totalRevenue FROM Orders WHERE status!='Bekor qilingan'`),
            dbQuery('SELECT COUNT(*) as totalProducts FROM Products')
        ]);

        res.json({
            totalOrders: parseInt(total.rows[0]?.total || 0, 10),
            pendingOrders: parseInt(pending.rows[0]?.pending || 0, 10),
            totalRevenue: parseInt(revenue.rows[0]?.totalrevenue || revenue.rows[0]?.totalRevenue || 0, 10),
            totalProducts: parseInt(products.rows[0]?.totalproducts || products.rows[0]?.totalProducts || 0, 10)
        });
    } catch (err) {
        handleError(res, err);
    }
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
        console.log(`Database mode: ${isPg ? 'PostgreSQL' : 'SQLite'}`);
    });
}

module.exports = app;
