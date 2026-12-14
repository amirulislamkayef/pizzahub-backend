import express from 'express'

app = express()
const port = process.env.PORT || 5000;

app.get('/',(req,res)=>{{
    res.send('Hello fom PizzaHub')
}})

app.listen(port,()=>{
    console.log(`PizzaHub is running on port ${port}`);
})
